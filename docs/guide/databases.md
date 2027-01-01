# Databases

When your app uses [PostgreSQL](https://www.postgresql.org/), [MySQL](https://www.mysql.com/), [MariaDB](https://mariadb.org/), [MongoDB](https://www.mongodb.com/) or [SQLite](https://www.sqlite.org/), OpsCrew runs the database next to
it on the same server, with a memory limit, a generated password and a data folder that every
deploy keeps. It costs nothing beyond the server memory it takes, which design shows with its
share of the server's price (see [Components](components.md)).

## What OpsCrew runs

| Database | Version | Memory limit (lowest) | Smallest server | Licence |
|---|---|---|---|---|
| PostgreSQL | 17 | 512 MB (256 MB) | 1 GB | PostgreSQL licence |
| MySQL | 8.4, the long-term release | 512 MB (384 MB) | 1 GB | GPL 2.0 |
| MariaDB | 12.3, the long-term release | 384 MB (256 MB) | 1 GB | GPL 2.0 |
| MongoDB | 8.0 | 768 MB (512 MB) | 1 GB | SSPL |

OpsCrew picks the database from the client library your app uses (`pg`, `mysql2`, `mongoose`,
`pymongo` …). MariaDB runs only when your app asks for MariaDB itself (for example [Laravel](https://laravel.com/)'s
`DB_CONNECTION=mariadb`); a MySQL app gets MySQL, since some of its data types do not load in
MariaDB. The GPL and the SSPL put no conditions on your app's own code when you run the database
for it; they are about sharing or offering the database software itself.

Each database runs from its official image, pinned by digest. Its patches come with
[Dependabot](https://docs.github.com/en/code-security/dependabot)'s pull requests and with `npx opscrew provision` after you update OpsCrew. Neither
moves it to a new major version, nor MySQL, MariaDB and MongoDB to a new release line (such as 8.4 to
9.0): that can need a data migration, so the choice is yours. A newer image restarts the database once,
at the deploy after you merge it, and the pull request names both versions (see
[When an image changes](supply-chain.md#when-an-image-changes)).

## What your app receives

| Database | Variables | Address |
|---|---|---|
| PostgreSQL | `DATABASE_URL` | `postgresql://app_runtime:<password>@db:5432/app` |
| MySQL | `DATABASE_URL` | `mysql://app:<password>@mysql:3306/app` |
| MariaDB | `DATABASE_URL` | `mysql://app:<password>@mariadb:3306/app` |
| MongoDB | `MONGODB_URI`, `DATABASE_URL` | `mongodb://app:<password>@mongodb:27017/app?authSource=admin` |

When your app reads its own variable for the address (for example `MYSQL_URL`), that one gets the
address too. OpsCrew generates each password, keeps it on the computer that ran
`npx opscrew provision` (never in your repository) and hands it to the server through your
repository's encrypted deploy secrets. The database listens only on the app's own network: no
port is open to the internet, or to other apps on the server.

PostgreSQL's address names `app_runtime`, a login that can only read and write data, and the
release command gets the same variables with `app_owner` (see [Two logins](#two-logins)). A
PostgreSQL made before OpsCrew 0.2.12 shows `app` here and in the split settings until it is
switched, and one older than version 15 until it is upgraded.

### The split settings

Many PHP apps read the database's host, port, name, user and password one by one instead of an
address. When your app reads `DB_HOST`, it gets them all from its PostgreSQL, MySQL or MariaDB, by
the names it reads. OpsCrew derives them and never asks for them:

| Setting | Names the app reads | PostgreSQL | MySQL | MariaDB |
|---|---|---|---|---|
| Host | `DB_HOST` | `db` | `mysql` | `mariadb` |
| Port | `DB_PORT` | `5432` | `3306` | `3306` |
| Database | `DB_DATABASE` or `DB_NAME` | `app` | `app` | `app` |
| User | `DB_USERNAME` or `DB_USER` | `app_runtime` | `app` | `app` |
| Password | `DB_PASSWORD` or `DB_PASS` | generated | generated | generated |

For a database on [a server of its own](split-placement.md), the host is its private address.
With two SQL databases, the app gets the settings of the one its `DATABASE_URL` names, else of the
first one, and design names it. If your app reads its own prefixed variable names instead (for
example `WORDPRESS_DB_*`, `DB_POSTGRESDB_*`, or `KC_DB_*`), map them with `services[].variables`
in `opscrew/declared.yaml` or `opscrew/plan.yaml` — see
[Mapping service settings to app-specific variable names](declared-app.md#mapping-service-settings-to-app-specific-variable-names-servicesvariables).
The password is kept like the other generated passwords. For a
web installer that asks for it once, read it on your computer: see
[An installer that asks for the database's password](builders.md#an-installer-that-asks-for-the-databases-password).

[Laravel](https://laravel.com/) reads these names too, so a Laravel app on MySQL, MariaDB or PostgreSQL gets them the
same way. When its `.env.example` leaves the `DB_HOST` line commented out, as a new Laravel app's
does, the app gets the database's address as `DB_URL` instead, the name Laravel reads it from. Its `REDIS_HOST`, `REDIS_PORT` and `REDIS_PASSWORD` come from the Valkey, Redis or
Dragonfly it uses. A value of its `.env.example` that chose a service, such as
`DB_CONNECTION=pgsql` or `QUEUE_CONNECTION=redis`, is given with that value, so the app uses the
service OpsCrew runs. The PHP driver of each service is in the image (see
[A plain PHP app](builders.md#a-plain-php-app)).

### MySQL and Node.js drivers

Your app needs no extra option to log in to OpsCrew's MySQL, whether it reads `DATABASE_URL` or
builds its connection from `DB_HOST` and the other settings.

MySQL 8.4 checks passwords with `caching_sha2_password`. Over the app's private network, which has
no TLS, a driver has to fetch the server's public key for that, unless the server remembers the
login. [mysql2](https://github.com/sidorares/node-mysql2) 3.26 and newer refuses to fetch it
(`PUBLIC_KEY_RETRIEVAL_NOT_ALLOWED`), directly or through Sequelize, TypeORM, Drizzle or Knex, and
so does MariaDB's Node.js driver, which Prisma's MariaDB adapter uses. PyMySQL fetches it, but only
with the `cryptography` package installed.

So OpsCrew's MySQL logs in as your app itself, over TLS inside its own container: when it starts,
at every health check (each 10 seconds) and with each password during a
[rotation](credential-rotation.md#services). The server then remembers the login for every driver.

A login by one of these drivers can still be refused in three moments. An app that connects again
gets through:

- **Right after MySQL restarts**, for about a second after the server answers again.
- **During a rotation**, for a moment after each change of the password, until the login that
  follows it.
- **After someone runs `FLUSH PRIVILEGES`**, until the next health check, up to 10 seconds.

Also good to know:

- **Change the password of the login `app` only with `npx opscrew rotate`.** MySQL's container keeps
  the password it logs in with, so after an `ALTER USER` of your own it no longer logs in for you.
- **An app deployed with OpsCrew before 0.2.18** gets this from its next `npx opscrew provision`:
  merge its pull request, or approve the plan in your Portainer or on this computer. The deploy
  creates the MySQL container again once, with its data kept, and the database is away while it
  restarts. Until then, `npx opscrew rotate` refuses to change this MySQL's passwords and names that
  command.
- **A login you made yourself, or [a device's](private-network.md)**, isn't remembered for you. With
  one of these Node.js drivers, set `allowPublicKeyRetrieval: true` in its connection's options, or
  add `?allowPublicKeyRetrieval=true` to its address. Do that only on a network you trust: the app's
  own, or your private network, which is encrypted.

## Two logins

Your app never logs in to PostgreSQL as its superuser. A bug or an injection in the app can then
read and write the app's data, but it can't change the schema, create logins, read password
hashes or reach the server through the database. Each PostgreSQL 15 or later has three logins:

| Login | Used by | What it may do |
|---|---|---|
| `app_runtime` | The web, the workers, cron and a preview's seed | Read, add, change and delete rows (`SELECT`, `INSERT`, `UPDATE`, `DELETE`) and use sequences. Nothing else. |
| `app_owner` | The release command, which runs your migrations | Owns the database, its schemas and everything your migrations create, so it can change the schema. |
| `app` | OpsCrew only: the setup, snapshots, restores, moves and rotation | The superuser. No container of your app gets its password. |

Design writes `logins: separate` under the database's options in `opscrew/plan.yaml`, and the first
deploy makes `app_owner` and `app_runtime` before the release command runs. The release command
reads the owner's login from its own file, `release.db.env`, beside `app.env`, so no other
container of your app has it.

- **Nothing at runtime may change the schema.** `CREATE TABLE`, `ALTER TABLE`, `CREATE TEMP TABLE`
  and `TRUNCATE` from the web, a worker or cron are refused. Put every schema change in a
  migration, which the release command runs as `app_owner`.
- **Row-level security applies to your app.** `app_runtime` doesn't own the tables, so a policy on
  a table limits the rows it sees, as it never did for the superuser.
- **Other logins see nothing of the app's data unless granted.** OpsCrew takes away the rights
  every login gets by default on the app's schemas and on temporary tables. The logins of
  [your devices](private-network.md) and of the [monitoring](monitoring.md) keep working.

Snapshots, restores, rollbacks, the restore drill and [moves](retarget.md) keep the owners and
the grants, those on the database itself too, so `app_runtime` works after each of them as before.
There are two exceptions: an object of another login than `app_owner` and `app_runtime`, such as a
table you made as the superuser, goes to `app_owner`, and a login you made yourself gets its rights
and settings on the database back only as the list below says.

They also keep the settings `app_owner` and `app_runtime` may make themselves, with `ALTER DATABASE app
SET …` or `ALTER ROLE … IN DATABASE app SET …`, such as a time zone or a `search_path`, and the
database's connection limit. OpsCrew names what it left out, never a setting's value:

- **a setting only a superuser may make**, such as `session_replication_role`, or a name of your own like
  `app.tenant`. Make it again as the superuser `app`;
- **a setting of a login you made yourself**, always, since OpsCrew doesn't have its password. Make it
  again as the superuser;
- **that login's rights on the database**, when it isn't there. Create the login, then grant them
  again;
- **a connection limit of 0**, which would keep your app out.

A few objects can't be restored at all. A restore of a snapshot that has one fails with PostgreSQL's
own message, and a [restore drill](snapshots.md) shows it before you need the snapshot:

- **an operator class or an operator family,** which only a superuser may create;
- **a check or a domain `app_runtime` made** whose function reads a table of `app_owner`'s;
- **a reference (foreign key) `app_runtime` made** to a table it may no longer refer to;
- **a partition `app_runtime` made** of a table that isn't its own.

The last three need an app that changes the schema while it runs. Make such objects in a migration
instead: they are `app_owner`'s then, and restore.

A comment on the database itself (`COMMENT ON DATABASE`) isn't restored either, and OpsCrew doesn't
name it. Comments on everything inside it are.

A restore, a move and the rebuild that [adds `vector`](#add-vector-to-an-existing-database) show this
in your terminal, and a rollback in its workflow's log. A drill doesn't: its copy is removed
afterwards. That rebuild refuses a database with settings or other logins before it starts, so it can
only name a connection limit of 0.

### Tables your migrations create

Every table and sequence `app_owner` creates is usable by `app_runtime` at once, with no grant
from you: PostgreSQL's default privileges give it the same rights as on the tables that exist,
`serial` and `IDENTITY` ids included. A schema `app_owner` creates later gets `USAGE` for
`app_runtime` the same way.

Default privileges cover only what `app_owner` creates. A table made by another login, for
example by hand as the superuser, needs its own grant.

### Granting anything else

Anything beyond reading and writing rows is yours to grant, in a migration, which runs as the
owner. Guard the grant, so the same migration also runs on a database on your computer that has
no `app_runtime`:

```sql
DO $$
BEGIN
  IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'app_runtime') THEN
    GRANT TRUNCATE ON TABLE cache TO app_runtime;
    GRANT TEMPORARY ON DATABASE app TO app_runtime;
  END IF;
END $$;
```

The first grant lets the app empty the table `cache`; the second lets it create temporary tables.
Grant only what your app uses.

Extensions your app created as the superuser before the switch stay the superuser's, and their
functions keep working for both logins.

### A library that makes its own schema

Some libraries create their schema or tables when the app starts, such as
[pg-boss](https://github.com/timgit/pg-boss) for job queues. As `app_runtime`, that is refused.
Create the schema in a migration instead, and let the runtime login create objects in it:

```sql
CREATE SCHEMA IF NOT EXISTS pgboss;
DO $$
BEGIN
  IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'app_runtime') THEN
    GRANT USAGE, CREATE ON SCHEMA pgboss TO app_runtime;
  END IF;
END $$;
```

Then start pg-boss with `createSchema: false`, so it doesn't try to create the schema itself. The
tables it makes there are `app_runtime`'s own. The same works for any library that creates its own
schema when the app starts.

### Repairing a database an earlier version restored

Up to OpsCrew 0.2.17, a restore, a rollback or a move gave `app_owner` the tables your app had made
itself, as pg-boss does. The app then gets `permission denied for table …` or `must be owner of
table …` on them. Restores by a later version keep their owner, but nothing in a database that was
already restored says whose they were, so you hand them back yourself, once:

1. On the server, in the app's folder, open the database as its superuser:

   ```bash
   docker compose exec db psql -U app -d app
   ```

2. In that session, first make psql look names up only in PostgreSQL's own schema, so nothing of
   your app's stands in for what the queries below use:

   ```sql
   SET search_path = pg_catalog;
   ```

   Every name is then printed with its schema, such as `public.job`. Use it in the next steps exactly
   as it is printed. If you open psql again, run this first again.
3. List the tables `app_runtime` can't read:

   ```sql
   SELECT c.oid::regclass AS name
   FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
   WHERE c.relkind IN ('r', 'p', 'v', 'm')
     AND n.nspname <> 'information_schema' AND n.nspname !~ '^pg_'
     AND c.relowner = 'app_owner'::regrole
     AND NOT has_table_privilege('app_runtime', c.oid, 'SELECT');
   ```

   A table your migrations made and then closed to `app_runtime` is on the list too: leave that one.
   Give back each one your app made. Its `serial` and `IDENTITY` sequences go with it:

   ```sql
   ALTER TABLE pgboss.job OWNER TO app_runtime;
   ```

4. List the sequences that belong to no column and that `app_runtime` can't use:

   ```sql
   SELECT c.oid::regclass AS name
   FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
   WHERE CASE c.relkind WHEN 'S' THEN NOT has_sequence_privilege('app_runtime', c.oid, 'USAGE')
       ELSE false END
     AND n.nspname <> 'information_schema' AND n.nspname !~ '^pg_'
     AND c.relowner = 'app_owner'::regrole
     AND NOT EXISTS (SELECT FROM pg_depend d WHERE d.classid = 'pg_class'::regclass
       AND d.objid = c.oid AND d.deptype IN ('a', 'i'));
   ```

   Give back each one your app made:

   ```sql
   ALTER SEQUENCE pgboss.numbers OWNER TO app_runtime;
   ```

5. If your app keeps files in the database as large objects, list those `app_runtime` can't read:

   ```sql
   SELECT l.oid
   FROM pg_largeobject_metadata l
   WHERE l.lomowner = 'app_owner'::regrole
     AND NOT EXISTS (SELECT FROM aclexplode(l.lomacl) a
       WHERE a.grantee = 'app_runtime'::regrole AND a.privilege_type = 'SELECT');
   ```

   Give back each one your app made, by its number:

   ```sql
   ALTER LARGE OBJECT 16447 OWNER TO app_runtime;
   ```

If the app also made schemas, functions or types itself, hand those back too, with `ALTER SCHEMA`,
`ALTER ROUTINE` and `ALTER TYPE … OWNER TO app_runtime`, in the same session. `\df+ pgboss.*` and `\dT+ pgboss.*` list a
schema's functions and types with their owners.

The same restores also lost the rights given on the database itself, such as
`GRANT TEMPORARY ON DATABASE app TO app_runtime`, and nothing in the database says which there were.
Look for `ON DATABASE` in your migrations and run those statements again, `REVOKE` too. They lost the
settings made with `ALTER DATABASE app SET …` and `ALTER ROLE … IN DATABASE app SET …` as well: run
those again too.

A snapshot taken before the first such restore still has the right owners, rights and settings,
whichever version took it. Restoring it with a later version brings them back without these steps, but
also the data of that day.

### PostgreSQL 15 or later

Separate logins need PostgreSQL 15 or later; OpsCrew runs 17. A database that pins an older
version keeps a single login, `app`, the superuser, and design and `npx opscrew provision` say
so. Nothing refuses the older version, but adding `logins: separate` to it by hand is refused.
To get separate logins, upgrade the database to 15 or later first (a new major version can need a
data migration), then add `logins: separate`.

### Switching an existing database

A PostgreSQL made before OpsCrew 0.2.12 keeps its single login, and upgrading OpsCrew changes
nothing on the server. Each `npx opscrew provision` then says how to switch. Before you do, make
sure nothing in your app changes the schema outside its migrations (see above).

1. Add `logins: separate` under the database's options in `opscrew/plan.yaml`:

   ```yaml
   services:
     - name: db
       kind: postgres
       version: "17"
       options:
         logins: separate
   ```

2. Run `npx opscrew provision`. It shows the switch as a plan you approve by its hash:
   - a snapshot of the database is taken first, and provision stops if it fails (a database that
     never ran has no data yet, so provision says so and goes on);
   - the database restarts once, for a few seconds, with two new passwords;
   - the next deploy makes `app_owner` and `app_runtime` and gives `app_owner` the database, its
     schemas and the app's tables, in one transaction;
   - from that deploy, the release command logs in as `app_owner`, and the app, workers and cron
     as `app_runtime`.
3. Deploy. If the setup fails, nothing changes: the deploy stops before the release command, and
   the running version keeps its old login. When a login called `app_owner` or `app_runtime`
   already exists with other rights, the setup says so: drop or rename it, then deploy again. A
   database with event triggers is refused: remove them with DROP EVENT TRIGGER first.

There is no going back: once a plan has `logins: separate`, provision refuses to remove it, since
that would give the app the superuser again.

### Rotating the passwords

`npx opscrew rotate db` changes the passwords of all three logins. On a server, none of them
restarts the database (in your Portainer, see the credential rotation page). See
[Rotating your app's credentials](credential-rotation.md#services).

## PostgreSQL extensions

Apps that need embeddings (`pgvector`), geospatial data (PostGIS), or built-in PostgreSQL `contrib`
extensions declare them under `options.extensions` on the PostgreSQL service in `opscrew/plan.yaml`.
OpsCrew installs each extension as the superuser `app` before your release command (migrations)
runs, so neither `app_owner` nor `app_runtime` ever needs superuser rights.

```yaml
services:
  - name: db
    kind: postgres
    version: "17"
    options:
      logins: separate
      extensions:
        - vector
        - pg_trgm
```

### Supported extensions and images

| Extensions | Image OpsCrew runs | Architectures |
|---|---|---|
| `pgcrypto`, `uuid-ossp`, `pg_trgm`, `citext`, `hstore`, `unaccent`, `fuzzystrmatch`, `btree_gin`, `btree_gist`, `ltree`, `intarray`, `cube`, `earthdistance`, `tablefunc`, `isn`, `lo`, `bloom` | `postgres:17.12-alpine` (no image change) | `amd64`, `arm64` |
| `vector` (plus any of the `contrib` extensions above) | `pgvector/pgvector:1.0.0-pg17-trixie` (pinned by digest) | `amd64`, `arm64` |
| `postgis`, `postgis_topology`, `postgis_raster`, `postgis_sfcgal` (plus any of the `contrib` extensions above) | `postgis/postgis:17-3.7-alpine` (pinned by digest) | `amd64` only |

- **PostGIS needs an `amd64` server:** the official `postgis/postgis` image publishes only `linux/amd64` manifests, so design and `npx opscrew provision` refuse placing a PostGIS database on an `arm64` host (your own server, a Portainer host, this computer, or an ARM cloud server type).
- **`postgis_topology` under separate logins:** OpsCrew keeps PostGIS's `topology` schema owned by the superuser `app` (neither app login receives `CREATE` on `topology`). `app_owner` receives `USAGE` on `topology`, DML on `topology.topology` and `topology.layer`, and `USAGE, SELECT` on `topology.topology_id_seq`, so migrations can call `topology.CreateTopology()`, `AddTopoGeometryColumn()`, and `DropTopology()`. `app_runtime` receives `USAGE` on `topology` and read-only `SELECT` on `topology.topology` and `topology.layer` (plus automatic default privileges on schemas `app_owner` creates), so your app can query and write `TopoGeometry` rows via `topology.toTopoGeom()` without DDL rights.
- **`vector` and PostGIS cannot be combined in one database:** no single official image ships both, so OpsCrew refuses combining them in the same PostgreSQL service before anything changes. Any unsupported extension name is refused the same way, listing the supported names above.
- **Snapshots, restores, restore drills, and moves** run with the database's extension image and preserve `vector` indexes, PostGIS geometry and topology data, and `spatial_ref_sys` under [Two logins](#two-logins) (keeping `app_owner` non-superuser).

### Adding extensions to an existing database

Extensions are installed when the database is created, before [Two logins](#two-logins) hands schema
ownership to `app_owner`. OpsCrew records the database's extension set in its local generated values
when `npx opscrew provision` creates it:

- **Same-image trusted extensions:** on a deployed PostgreSQL database with `logins: separate` on a
  cloud server or your own Linux server, adding extensions that keep the same pinned PostgreSQL
  image (for example adding `pg_trgm` or `pgcrypto` to an existing `postgres:17.12-alpine`,
  `pgvector`, or `postgis` database) is probed read-only against PostgreSQL's
  `pg_available_extension_versions.trusted` catalog. When every missing extension is marked trusted,
  `npx opscrew provision --plan-only` shows a hash-bound plan; approving it enables the extensions
  in place in one transaction as `app_owner` (`SET LOCAL ROLE app_owner; CREATE EXTENSION IF NOT
  EXISTS ... CASCADE;`) with no container restart or downtime, verifies `pg_extension`, and updates
  local generated values. Untrusted extensions (where `trusted` is false) are never enabled in
  place.
- **Adding `vector` to stock PostgreSQL 17:** see [Add vector to an existing database](#add-vector-to-an-existing-database) below.
- **Other changes on a database with data:** removing extensions or switching to other images is
  refused before anything changes. Keep `extensions` as it was (or create a new PostgreSQL service
  with the extensions you need).
- **Never-started databases:** if a database has never started yet (has no data), you can still
  adjust `options.extensions` before the first deploy.

#### "functions or operators in the schema public that are named like PostgreSQL's own"

An extension's setup runs as the superuser, in the schema `public`, which is `app_owner`'s with
[separate logins](#two-logins). A function or an operator of your app's there with the name of one of
PostgreSQL's, such as your own `gen_random_uuid()`, could be used by it instead of PostgreSQL's. So
OpsCrew adds no extension and updates none while there is one, and the message names each. The
extensions you already have keep working.

Rename the function, or move it to another schema, then run the command or the deploy again:

- **By hand,** on the server, in the app's folder. Open the database as `app_owner`:

  ```bash
  docker compose exec db psql -U app_owner -d app
  ```

  ```sql
  ALTER FUNCTION public.gen_random_uuid() RENAME TO app_random_uuid;
  ```

  An operator can't be renamed, only moved: `ALTER OPERATOR public.= (text, text) SET SCHEMA mine;`.
- **In a migration,** deployed before the extension is in `opscrew/plan.yaml`. While the plan has the
  extension, the setup stops the deploy before your migrations run.

Tables, views and indexes that use the function keep using it under its new name. Your app's own SQL
and the text of other functions don't follow: change the name there too.

#### "still has a transaction open after 30 seconds that has written to the database"

With separate logins, before OpsCrew adds or updates an extension, it also waits for the transactions
that are open at that moment and have written something: a migration you run by hand, or a long write of
your app's. After 30 seconds it stops, installs and updates nothing, and names the session and login of
each one. Run the command or the deploy again when it's done, or end it first. Short writes don't hold
it up, however many your app makes. A deploy with no extension to add or update doesn't wait.

### Restores keep the extensions in your plan

Every restore of a snapshot loads the dump into a newly created database: in place, in a restore
drill, in your Portainer's scheduled drill and on the new side of a [move](retarget.md). OpsCrew
keeps the extensions listed under `options.extensions` through that, even when the dump was taken
before they were added:

- Before anything is dropped, the restore checks that the database's image offers every one of
  them. If one is missing, for example because the service still runs `postgres:17.12-alpine` while
  the plan asks for `vector`, the restore stops with a message naming the extensions, and the
  database stays as it was.
- The superuser `app` then installs each one the dump lacks into `public`. With a single login,
  that happens once the whole dump is loaded. With [separate logins](#two-logins), it happens
  after the dump's own schemas and extensions are back and before `app_owner` gets the database.
  Either way, `public` still belongs to the superuser at that moment. OpsCrew refuses to install
  into a `public` that another login controls. An extension the dump already has stays where the
  dump put it.
- Your data, the owners, the sequences' values and `app_runtime`'s rights come back exactly as
  the dump has them. Indexes are rebuilt by the database's own image, so text indexes match its
  collation (glibc on the `pgvector` image, musl on Alpine).

A restore never removes an extension that isn't in your plan: one the dump has comes back with it.
The check before the drop covers the extensions in your plan only. If the dump has an extension
the image lacks, the restore fails after the database was emptied. The snapshot itself stays as it
was, so restore it again once the service runs an image that has that extension.

### Add vector to an existing database

OpsCrew can move a populated PostgreSQL 17 database from its pinned Alpine image, this
release's or an earlier one's, to the pinned Debian pgvector image on a single cloud server or your own
Linux server. The database must use [separate logins](#two-logins), the standard data directory and locale, and the generated GitHub
Actions deployment. The upgrade adds `vector` and can keep or add supported `contrib` extensions.
Provision explains any unsupported catalog objects, replication, additional databases, poolers or
other conditions it finds. Keeping the existing database is always an option.

Regenerate and merge the deployment workflow and its generated step scripts first. Its PostgreSQL
maintenance pause also gates explicit image deployments and rollback dispatches.

1. Add `vector` to the service’s `extensions`, then run `npx opscrew provision --plan-only`.
   Review the source identity, target image, collation change and disk requirement. Approving
   the displayed rehearsal hash creates a private archive and restores it into a network-isolated
   candidate. The original database continues accepting writes. The rehearsal ends with a stopped
   candidate and its SHA-256 receipt on the server.
2. Run `npx opscrew provision --plan-only` again. Approving the staging hash pauses deployments
   for this environment, waits for running deployments to finish, and prepares the plan, Compose
   file and generated deployment commands for the replacement database in your checkout. Review
   and merge every listed file into the deployment branch. The app
   stays online while deployments are paused.
3. Run `npx opscrew provision --plan-only` from the provisioning environment. Review the distinct
   cutover hash, commit, containers, disk estimate and expected downtime. Apply the displayed
   command with `--approve <cutover-hash> --confirm <app>`. OpsCrew stops writers, preserves the
   original data directory, and takes a fresh backup from an isolated copy of the stopped source.
   It verifies restored roles, extensions, row contents, sequences and large objects before the
   pgvector database accepts traffic. The generated Compose binds the verified data directory and
   its existing `PG_VERSION` file. The successful cutover resumes the writers and deployments.

If the deploy login cannot write beside the original PostgreSQL directory, the online rehearsal
can use a private folder directly under the provisioned data root. The data root must belong to
that login, share the source filesystem, and exclude group and other writes. The plan shows and
binds the exact archive path. OpsCrew verifies any existing rehearsal before selecting its next step.
When the default stock PostgreSQL command uses its own regular
`postgresql.conf` inside the data directory, the verified receipt also supports staging and cutover.
The downtime plan binds the original config file's identity and checksum and the supporting configuration. During the window OpsCrew writes a synchronized mode-0600 `pristine.tar` and its SHA-256 receipt under the private per-window folder. The deploy login owns these backup files. An isolated Docker volume holds the working copy and is removed after use or on recovery. Keep the pristine archive and its checksum together according to your backup retention policy. The database's own operating-system account then moves its
configuration aside on the stopped original. An old release cannot start that database. Recovery
before the replacement accepts traffic returns the same file to its original name. The protected
parent and other applications keep their existing permissions. The separate copy requires space
for five times the physical source size plus 1 GiB before the window starts.

Alpine and Debian can order the same text differently. A unique index can consequently fail to
rebuild. An interruption before the replacement accepts traffic can recover the original cluster.
After that point, recovery keeps the replacement and its new writes. Rerun the command with the
same approved hash to resume an interrupted window. Keep the original cluster, rehearsal and final
archives, and protected receipts on the server until your retention policy allows their removal.

An operator with the environment's recovered credentials can continue from another checkout. The
server holds the protected release record. If the deployment branch advanced, fetch it and review
the reconciliation hash. The newer commit must descend from the approved one and retain the same
plan, Compose file, deployment workflow and the helper files it runs before deployments resume. Fix incompatible changes with a forward
commit. To cancel before the replacement accepts writes, run
`npx opscrew provision --cancel-postgres-rebuild --plan-only`. Approve the cancellation, merge
the proposed restoration of the source release if needed, then approve resuming deployments.

If you replace the whole server, recover the environment credentials and deploy the reviewed
runtime files onto the replacement. Its strict database bind leaves the app offline until
its data exists. Run `npx opscrew restore <snapshot-id> --only <service> --from offsite`
with your off-server backup key, or use a complete snapshot already copied to the replacement.
The cold-restore approval names the replacement machine, Compose checksum, archive checksum
and database generation. With an off-server copy, the first approval downloads the archive
and the next approves its exact bytes. The restore builds the replacement in isolation, checks
the extension and roles, then installs it in the verified directory. Run the normal deployment
to start serving again.

### Retire retained pre-cutover folders and archives

After a `pgvector` cutover has been live and your retention policy allows reclaiming disk space,
run `npx opscrew db retire-source` (or `npx opscrew db retire-source <db>` when an app has more
than one migrated database):

1. Run `npx opscrew db retire-source --plan-only`. OpsCrew verifies that this machine's local
   generated values record the matching verified generation, that no rebuild checkpoint or deploy
   pause is open, and that the new generation container is running the pinned `pgvector` image,
   mounting its verified generation folder, and passing `pg_isready`. It then lists every retained
   pre-cutover folder and dump archive, its measured size, the total reclaimable disk space, and
   the source retirement hash, changing nothing.
2. Approve the permanent removal in a terminal by typing the database name (or in a script with
   `npx opscrew db retire-source --approve <hash> --confirm <db>`). OpsCrew re-verifies the live
   database and removes only the approved retained paths.

What `retire-source` removes and what stays untouched:

- **Standard layout (`/srv/data/<app>/`):** removes retained pre-cutover folders (`<db>.original-<hash>`),
  rehearsal candidate folders (`<db>.pgvector-17`), and dump archives (`.opscrew-rebuild-<db>.dump`).
  The live generation folder (`<db>.pgvector-17-<generation>`) and the `<db>` source fence marker
  stay untouched.
- **Private layout (`/srv/data/.opscrew-rebuild.<app>.<db>/`):** removes the rehearsal and cutover
  working artifacts inside that private folder (`data`, `source.dump`, `receipt`, `identity`,
  `container`, `archive.sha256`, `cutover-*`, `window-*`, and `returned-*`). The live generation
  folder (`live-<generation>`) and the fenced host-owned original directory at
  `/srv/data/<app>/<db>` stay untouched.

## A connection pooler for PHP apps

A PHP app opens a new connection to PostgreSQL on every request, and PostgreSQL starts a new
process for each one, which can add more than a tenth of a second to every page that reads the
database on a small server. [PgBouncer](https://www.pgbouncer.org/) sits between the app and
PostgreSQL, keeps a few of PostgreSQL's connections open and hands them to each request in turn,
so pages get faster without a change to your code.

### Turning it on

The pooler needs [separate logins](#two-logins). Add `pooler: pgbouncer` next to
`logins: separate` under the database's options in `opscrew/plan.yaml`:

```yaml
services:
  - name: db
    kind: postgres
    version: "17"
    options:
      logins: separate
      pooler: pgbouncer
```

Then run `npx opscrew provision` and deploy. Without `logins: separate`, provision refuses the
pooler before it changes anything. For a new PHP app with PostgreSQL 15 or later, design writes
`pooler: pgbouncer` for you; for a PHP app already deployed without it, each
`npx opscrew provision` prints a line on how to add it, and changes nothing because of it.

The deploy then runs a service called `<db>-pooler` (`db-pooler` for `db`) next to the database,
with a memory limit of 32 MB and no port open outside the app's network. Only the app's web
process and cron reach the database through it: in `app.env`, `DATABASE_URL` and the split
settings name `db-pooler` and port `6432` instead of `db` and `5432`, with the `app_runtime` login.
For a database on [a server of its own](split-placement.md), the pooler runs on that server, at its
private address. The pooler holds no data, so snapshots, restores and moves work as without it.
A worker or service of your app can't be called `<db>-pooler`.

### Migrations and workers connect directly

The release command, which runs your migrations as `app_owner`, never goes through the pooler: its
`release.db.env` keeps PostgreSQL's own address, `db` and port `5432`, by every name `app.env` gives
the database under, `DB_HOST` and `DB_PORT` too.

Your workers (`queue:work`, Horizon and the like) don't go through it either. A worker keeps its
connection open for as long as it runs, so through the pooler it would hold one of the pooler's
connections all that time, and a few workers would leave web requests waiting. The workers read
`worker.db.env` after `app.env`: PostgreSQL's own address with the `app_runtime` login. The deploy
writes it next to `app.env`, readable only by its owner, and a credential rotation and a move
rewrite it with `app.env`.

### How it hands out connections

The pooler gives each connection of your app a PostgreSQL connection of its own for as long as it
stays open, which for PHP is one request. When the request ends, the connection goes back to the
pooler, which resets it (`DISCARD ALL`) and hands it to the next request, already warm.

- **Everything works through it:** prepared statements, `SET`, locks, `LISTEN` and temporary
  tables all behave as they do on a direct connection, for as long as that connection stays open.
- **Up to 20 at a time:** at most 20 of your app's connections are open at once. A request beyond
  that waits until one is free, which for PHP's short requests is a matter of milliseconds.
- **At most 100 waiting or open:** past 100 connections to the pooler at once, it refuses new ones.

### Changing its limits

Set `poolSize` (the 20) and `maxClients` (the 100) next to `pooler` in `opscrew/plan.yaml`, then run
`npx opscrew design`, `npx opscrew provision` and deploy:

```yaml
    options:
      logins: separate
      pooler: pgbouncer
      poolSize: 40
      maxClients: 400
```

- **Both need the pooler,** and `maxClients` can be at most 900 and never below `poolSize`. One you leave
  out keeps its default, so a `maxClients` below 20 needs a smaller `poolSize` too.
- **The pool must fit PostgreSQL.** PostgreSQL takes 100 connections and keeps 3 for its superuser,
  which leaves 97 for the pool and everything that connects directly. Design counts one connection
  for the release command and one for each copy of each worker on each of its servers, and refuses a
  `poolSize` that doesn't fit beside them, with the numbers and the largest that does. With
  [workers that scale](scaling.md#workers-that-scale-on-their-queue), it checks the default pool too.
- **What it can't count:** leave room yourself for a worker that opens several connections of its
  own, OpsCrew's monitoring, an app that reads from
  [a standby](#read-replicas-and-a-standby) while its reads go to the primary, and any dashboard or
  script you connect.
- **Memory:** each open connection takes memory from the database's own limit. With a much larger
  pool, raise the database's `memoryMb` too.
- **A short interruption:** the deploy starts the pooler again with the new limits, which closes the
  connections through it. Requests running at that moment can fail for a few seconds.

### Apps in other languages

Apps in Node.js, Python, Ruby, Go and most other languages keep their own pool of connections
inside the app, open for as long as the app runs. Through the pooler, each of those would hold one
of its connections all that time, so they gain nothing from it, and design doesn't write it for
them.

## Read replicas and a standby

A PostgreSQL can have a standby: a second copy on another server of the app's
[private network](private-network.md) that follows every change of the database, a few moments
behind. Your app can send reads to it, and when the database's server fails you can switch the app
to it with one approved command. OpsCrew uses PostgreSQL's own streaming replication, with nothing
else installed on the servers.

- **One standby per database**, PostgreSQL only. MySQL, MariaDB and MongoDB get none.
- **It needs a second server**: one OpsCrew creates or [one you already have](own-server.md),
  at the same provider or another one. In a [Portainer](portainer-target.md), on
  [your computer](localhost.md), on a hosting account or on a managed cloud, `replica` is refused.
- **It follows asynchronously.** A write is done once the primary has it, so a standby that is down
  never holds up your app. The price is that the standby can be a little behind (see
  [Read your writes](#read-your-writes)).
- **Nothing switches by itself.** OpsCrew never promotes the standby on its own; you do, with
  `npx opscrew db promote` (see [Switching to the standby](#switching-to-the-standby)).

### Adding a replica

A replica runs on a server of its own, which the deploy updates. GitHub Actions and Forgejo or
Gitea deploy to such servers; GitLab CI and Azure Pipelines deploy to the app's server only, so
OpsCrew refuses extra servers, and with them a replica, on those two.

Add the standby's server to `opscrew/plan.yaml` as for [a server of its own](split-placement.md),
and name it under `replica` on the database:

```yaml
servers:
  - name: standby
    target: { provider: hetzner, mode: vps-compose }
services:
  - kind: postgres
    name: db
    replica:
      server: standby
```

The primary stays where it is: on the app's server, or on its own server (`server`). The standby
can't be on the primary's own server, since it would fail with it.

1. Run `npx opscrew design`. It sizes the standby's server for the database's memory (and the
   pooler's, when the database has one), puts it on the private network and shows its price.
2. Run `npx opscrew provision` and approve its plan. It fills in `replica.maxSlotWalKeepGb` (see
   [The disk limit](#the-disk-limit)) and says so. For a database that already runs, the plan says
   it restarts once, for a few seconds, at the next deploy, to turn replication on, and how much
   the first copy moves.
3. Merge the pull request with the deployment files and wait for the deploy to succeed.
4. Run `npx opscrew provision` again. It asks you to approve the copy, showing the commands it
   runs: a one-off container of the database's own image runs `pg_basebackup` on the standby's
   server, which copies the database over the private network. The primary keeps running. Provision
   then waits up to 10 minutes for the standby to stream and records it under
   `deployment.replicas` in `opscrew/plan.yaml`. A copy that failed tries again at the next
   `npx opscrew provision` while the standby's data folder is still empty. When it left files
   there, provision says so and copies nothing: `npx opscrew db replica rebuild` empties the
   folder and copies again (see [Copying the standby again](#copying-the-standby-again)).
5. Run `npx opscrew provision` once more. It stores your app's read variables naming the standby
   (see [What your app reads from](#what-your-app-reads-from)), and the app gets them at the next
   deploy. Merging the pull request this provision opens starts no deploy when it changes only
   `opscrew/plan.yaml`: run `opscrew-deploy.yml` on `main` in GitHub Actions, or wait for your
   next push.

The standby logs in to the primary as `replicator`, a login that can only copy the database. Its
password is generated and kept like the database's other passwords, never in your repository or on
a command line.

`npx opscrew rotate db` also writes the database's new passwords into its env file on the
standby's server, so they are there if the standby becomes the primary, and restarts nothing
there: the standby replays the primary's changes, password changes included. It keeps the
`replicator` password as it is and says so, because changing it also needs a change on the
standby that OpsCrew doesn't make yet.

The replication runs inside the private network, which encrypts it, so PostgreSQL's port is never
open to the internet. Both servers run the same pinned image with the same settings, and
`pg_hba.conf`, the file of who may log in from where, is one OpsCrew writes for both: the image's
own rules, plus the `replicator` login from the two servers' private addresses.

A deploy starts the database on the standby's server only when its folder holds a copy of the
primary. An empty folder never becomes a second, empty primary: the deploy keeps it stopped and
says that provision copies it.

### The disk limit

While the standby is down or behind, the primary keeps the changes it hasn't received yet, so it
can catch up when it comes back. `replica.maxSlotWalKeepGb` caps them, so a standby that stays
down can never fill the primary's disk and stop your app.

- **Provision fills it in**: the smaller of 10 GB and 20 % of the primary's disk, or 10 GB when
  OpsCrew can't tell the disk's size. Set it yourself (1 to 1000) to change it.
  `npx opscrew provision --plan-only` shows the limit it would set without writing it; the run
  that applies writes it.
- **Past the limit**, the primary drops the oldest changes and keeps running. The standby can then
  no longer catch up and must be copied again with `npx opscrew db replica rebuild` (see
  [Copying the standby again](#copying-the-standby-again)).

How long a standby can be down and still catch up depends on how much your app writes: a busy app
fills 10 GB sooner than a quiet one.

### What status and advise show

`npx opscrew status` shows one line under the database for its standby, read from the primary:

```text
replica on standby (hetzner): streaming, 120 kB behind, replay 0.3 s, slot reserved
replica on standby (hetzner): not connected, slot extended, 2.1 GB kept
replica on standby (hetzner): not copied yet; `npx opscrew provision` copies it
```

After a promotion, the line names the old primary's server instead, for example
`data is the old primary, stopped; run npx opscrew db replica rebuild`.

- **`streaming`**, with the bytes the standby is behind and how long ago its last change was
  applied.
- **The slot's state**, PostgreSQL's own word for how safe the kept changes are: `reserved` and
  `extended` are fine; `unreserved` means the primary keeps more than the limit for the standby and
  may soon drop changes it still needs; `lost` means it has dropped them. A slot that is gone counts
  as `lost`.
- **`npx opscrew advise`** warns at `unreserved`, with how much the primary can still write before
  the standby is lost, and asks you to check that the standby's server is on. A standby that
  connects again catches up by itself. At `lost` it explains that the standby must be copied again
  and gives the command.

### A replica is not a backup

Every change reaches the standby at once, mistakes included: a dropped table or a bad migration is
on the standby a moment later. Keep your [backups](#backups) as they are.

- **Snapshots stay on the primary:** the ones before each release, the scheduled ones, their copy
  off the server and the restore drills never run on the standby.
- **A snapshot restore** (`npx opscrew restore <id>`) runs on the primary and reaches the standby
  through replication. Its plan says so, and the standby needs nothing more.
- **A whole-server restore** (`npx opscrew restore --server`) of either server replaces a data
  folder, so its plan copies the standby again afterwards.

### What your app reads from

Your app gets the standby's address next to the primary's:

| Variable | Given | Address |
|---|---|---|
| `DATABASE_REPLICA_URL` | always, with a replica | `postgresql://<login>:<password>@<the standby's private address>:5432/app` |
| `DB_READ_HOST`, `DB_READ_PORT` | when your app reads `DB_HOST` ([the split settings](#the-split-settings)) | the standby's private address, `5432` |

The standby's address is its private address, or `db` (its Compose name) when the standby runs on
the app's own server.

- **The same login** as `DATABASE_URL`: `app_runtime` with [two logins](#two-logins)
  (`logins: separate`), otherwise `app`. It connects directly, never through
  [the pooler](#a-connection-pooler-for-php-apps).
- **They name the primary** until the standby is recorded as streaming, and again once a
  promotion stopped it.
- **They keep naming the standby while it is down.** Reads sent to it then fail, and once its
  slot is `lost` (see [The disk limit](#the-disk-limit)) they grow more and more out of date until
  it is copied again. An app that can't take either keeps its reads on the primary.
- **The release command** gets none of them: migrations always run on the primary.

OpsCrew doesn't change your app's code. Your app reads from the standby only once its own
configuration sends reads there, as below for each framework. Until then, the standby is there for
a switch only.

#### Rails

Rails' [multiple databases guide](https://guides.rubyonrails.org/active_record_multiple_databases.html)
adds a replica entry to `config/database.yml` and connects the models to both:

```yaml
production:
  primary:
    url: <%= ENV["DATABASE_URL"] %>
  primary_replica:
    url: <%= ENV["DATABASE_REPLICA_URL"] %>
    replica: true
```

```ruby
class ApplicationRecord < ActiveRecord::Base
  primary_abstract_class
  connects_to database: { writing: :primary, reading: :primary_replica }
end
```

To switch automatically, add this to `config/environments/production.rb`:

```ruby
config.active_record.database_selector = { delay: 2.seconds }
config.active_record.database_resolver = ActiveRecord::Middleware::DatabaseSelector::Resolver
config.active_record.database_resolver_context = ActiveRecord::Middleware::DatabaseSelector::Resolver::Session
```

`POST`, `PUT`, `PATCH` and `DELETE` requests then use the primary, and so do the same session's
`GET` and `HEAD` requests for 2 seconds after a write; other requests read from the replica.
Rails runs migrations on the primary only.

#### Laravel

Laravel's [read and write connections](https://laravel.com/docs/12.x/database) go in the `pgsql`
connection of `config/database.php`:

```php
'pgsql' => [
    'driver' => 'pgsql',
    'read' => [
        'host' => [env('DB_READ_HOST', env('DB_HOST', '127.0.0.1'))],
        'port' => env('DB_READ_PORT', env('DB_PORT', '5432')),
    ],
    'write' => [
        'host' => [env('DB_HOST', '127.0.0.1')],
    ],
    'sticky' => true,
    // … the rest of the connection as it is
],
```

The `read` port matters with the pooler: `DB_PORT` is then the pooler's `6432`, while the standby
listens on `5432`. With `sticky`, a request that wrote reads from the primary for the rest of that
request; the next request reads from the standby again.

#### Django

Django's [multiple databases](https://docs.djangoproject.com/en/stable/topics/db/multi-db/) page
adds a second entry and a router. With [dj-database-url](https://github.com/jazzband/dj-database-url),
if your app already reads `DATABASE_URL` with it:

```python
DATABASES = {
    "default": dj_database_url.parse(os.environ["DATABASE_URL"]),
    "replica": dj_database_url.parse(os.environ["DATABASE_REPLICA_URL"]),
}
DATABASE_ROUTERS = ["myapp.routers.PrimaryReplicaRouter"]
```

```python
class PrimaryReplicaRouter:
    def db_for_read(self, model, **hints):
        return "replica"

    def db_for_write(self, model, **hints):
        return "default"

    def allow_relation(self, obj1, obj2, **hints):
        return True

    def allow_migrate(self, db, app_label, model_name=None, **hints):
        return db == "default"
```

`allow_migrate` must refuse the replica, or `migrate` tries to change it and fails. Django's own
page warns that this router does nothing about the replica's lag.

#### Prisma

Prisma's [read replicas extension](https://www.prisma.io/docs/orm/prisma-client/setup-and-configuration/read-replicas)
(`npm install @prisma/extension-read-replicas`) takes a second client for the replica. With the
`pg` driver adapter:

```ts
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "@prisma/client";
import { readReplicas } from "@prisma/extension-read-replicas";

const primary = new PrismaClient({
  adapter: new PrismaPg({ connectionString: process.env.DATABASE_URL }),
});
const replica = new PrismaClient({
  adapter: new PrismaPg({ connectionString: process.env.DATABASE_REPLICA_URL }),
});
export const prisma = primary.$extends(readReplicas({ replicas: [replica] }));
```

Reads such as `findMany` then go to the replica, and writes and `$transaction` to the primary.
`prisma.$primary()` sends a read to the primary. Prisma's page shows the setup for your Prisma
version.

#### SQLAlchemy

SQLAlchemy's [session guide](https://docs.sqlalchemy.org/en/20/orm/persistence_techniques.html)
recommends choosing a reader or a writer session up front, for each piece of work, over routing
statement by statement. Build the reader's engine the way your app already builds the writer's
from `DATABASE_URL`:

```python
writer = sessionmaker(create_engine(os.environ["DATABASE_URL"]))
reader = sessionmaker(create_engine(os.environ["DATABASE_REPLICA_URL"]))

with reader() as session:
    ...  # reads only
with writer.begin() as session:
    ...  # writes, and the reads that follow them
```

#### Node.js with node-postgres

A [node-postgres](https://node-postgres.com/apis/pool) pool connects to one address, so make a
second pool for the replica and use it for the queries you choose:

```js
import pg from "pg";

export const primary = new pg.Pool({ connectionString: process.env.DATABASE_URL });
export const replica = new pg.Pool({ connectionString: process.env.DATABASE_REPLICA_URL });
```

### Read your writes

The standby is behind the primary by its lag, usually a fraction of a second, sometimes more. A read
from it right after a write can miss that write: a form that saves a row and then shows it, a login
followed by a look-up of the session, a job queued after a commit that reads the new row.

- **Rails** covers the same session for its `delay` after a write, and **Laravel**'s `sticky` the
  same request. Neither covers another user or the next request. **Django** and **Prisma** have
  nothing built in.
- **Send to the primary:** reads that follow a write, everything inside a transaction, and your
  queue workers.
- **The standby refuses** every write and anything that needs one: `SELECT … FOR UPDATE` or
  `FOR SHARE`, `nextval()`, `LISTEN` and `NOTIFY`, temporary tables, `ANALYZE`, `VACUUM` and
  `CREATE INDEX`. Such a query fails on the standby with an error, so it belongs on the primary.

### Traffic between providers

A standby at another provider than its primary works the same way, over the private network. Its
traffic leaves the primary's provider, which may count it toward the server's included traffic or
bill it. OpsCrew reads no traffic prices; it gives you the volumes to compare with that provider's
terms:

- **design** adds a line saying the traffic leaves the primary's provider;
- **provision**'s plan shows the first copy's size and about how much the database changes in a
  day, which is what the standby receives after that.

### Switching to the standby

When the primary's server fails, or you want to take it down, `npx opscrew db promote` makes the
standby the primary and points your app at it. It is a plan you approve by its hash:

```bash
npx opscrew db promote --plan-only                       # the plan and its hash, nothing changes
npx opscrew db promote --approve <hash> --confirm standby
```

Both this command and [the rebuild](#copying-the-standby-again) take the database's name as
`opscrew/plan.yaml` names it (`npx opscrew db promote [db]`), needed only when several databases
have a replica.

Without `--approve`, it shows the plan and asks you to type the standby's server name. The plan
reads the standby first, and the primary when it is reachable, and shows how far behind the
standby is: writes the standby hasn't received yet don't reach the new primary. Then, each step
written to the audit log:

1. **The app's deploys pause**, so a deploy from the old files can't point the app back at the old
   primary. The app is also held on its servers until the end, so no restore, `opscrew start` or
   autoscaler touches it meanwhile, and `opscrew status` says that a promotion holds it. The scheduled
   check goes on as always, so a promotion that was left half way is noticed.
2. **The old primary is stopped** (fenced): its database and pooler stop, and Docker won't start
   them again after a reboot. Two primaries never take writes at once.
3. **The standby is promoted**, and OpsCrew checks that it takes a write.
4. **The app is pointed at it**: its env files are rewritten on every server that runs it, and the
   app's processes restart, with the pooler beside the new primary.
5. **The health route is checked.** An app you had stopped with `npx opscrew stop` stays stopped:
   its processes are created again on the new files without being started, and nothing is checked.
   A single service you had stopped with `npx opscrew stop --service <name>` starts again, as it
   does at each deploy.
6. **`opscrew/plan.yaml` is rewritten:** the database's `server` is the former standby's server,
   `replica.server` the old primary's, and `deployment.replicas` says the old primary is stopped.

When the old primary's server can't be reached, OpsCrew can't stop its database. The plan then asks
for a second typed name, the old server's, to confirm it is off: turn it off first, in the
provider's console. In a script that is `--confirm-off <the old server>`. A database that comes
back on that server later is stopped by the next deploy, since its folder holds no standby copy.

If a step fails, the run stops and says what it did. Before the old primary is stopped, it also ends
the hold and the pause that it began, so everything is as it was. After that, both stay, and the
same command goes on from there. `opscrew/plan.yaml` changes only at the end. When it can see that
another run went on with the same promotion meanwhile, or can't tell, it leaves both to that run.

**With several databases**, you can promote a second one before the first one's pull request is
merged, for example when a dead server held both. The first promotion's pause stays as it is, also
when the second one fails or is ended: the deploys resume once the deploy branch has every service
on the server it runs on now.

**To end a promotion that was interrupted** (Ctrl-C, or this computer went off) without promoting,
run `npx opscrew db promote` again and don't approve its plan. While the old primary still runs as
before, OpsCrew then asks whether to end that promotion: it removes the hold and resumes the
deploys, and starts or stops nothing. If a server restarted meanwhile, the app may be down
(encrypted data opens, but the hold keeps the app stopped): OpsCrew then tells you to run
`npx opscrew start`. In a script, `--approve` with the ending's own hash, which a
run without `--approve` shows, does the same. Once OpsCrew began to stop the old primary, only
finishing the promotion ends it.

- A server that doesn't answer then keeps its hold. OpsCrew names it: once it answers, run the
  command again the same way.
- When OpsCrew can't offer to end the pause, the plan says why and how to end it by hand. One that
  OpsCrew 0.2.17 or earlier wrote doesn't name its database, so it always takes that way.

The command reads the standby first, so the standby must answer. If its server or its database is
gone for good, the old primary still runs and you never confirmed to a run that the old server was
off, end the interrupted promotion by hand: as the deploy user, remove `.snapshots/.held` in the
app's folder on each of its servers (check that its first line begins with `promotion`), and
`.stopped` on the app's own server when it names `promotion-`. Then remove the environment from the
repository variable `OPSCREW_DEPLOY_PAUSED`.

From [Claude Code](mcp-clients.md), the tool `opscrew_db_promote` returns the plan and its hash
first, changing nothing. Called again with that hash as `planHash`, it promotes only after you
type the server name, or both names, in its dialogs; a plan that changed since is refused. When you
don't approve it and an earlier run was interrupted, a second dialog asks whether to end that. The
rebuild has no tool: run it in your terminal.

#### After a promotion

The deploys stay paused until the deploy branch holds the promoted `opscrew/plan.yaml`, with every
service it lists on the same server as in this computer's:

1. Run `npx opscrew provision`. It publishes the rewritten files in a pull request.
2. Merge the pull request.
3. Run `npx opscrew provision` again. It resumes the deploys and starts one.

Until then, a deploy that starts skips its deploy job, and its run says why: the database's
promotion is being published. `npx opscrew rollback` is refused in that time too, since it would
deploy files from before the promotion.

Provision refuses an `opscrew/plan.yaml` that doesn't record the promotion, since its files would
point the app back at the old primary:

- **If the promotion stopped part way**, run `npx opscrew db promote` to finish it, or to
  [end it](#switching-to-the-standby) while the old primary still runs.
- **If it finished**, on this computer or another, pull the latest file (`git pull`), then run
  `npx opscrew provision` again.

Then `npx opscrew db replica rebuild` makes the old primary the standby again. It is refused until
the deploys have resumed, since it replaces the record that provision knows the promotion by.

**While the app moves to [another Cloudflare account](cloudflare-move.md)**, the same steps work. Until
that move ends, `npx opscrew provision` publishes only the promotion, without calling Cloudflare or
your server's provider:

1. It opens the pull request with the promoted `opscrew/plan.yaml` and the deployment files that say
   where the database runs, after your approval. The infrastructure files wait for the first
   provision after the move.
2. It gives the GitHub deploy secrets that held the old primary's address the new one, for every
   server that runs the app. That needs its own approval, bound to a hash. The app's other settings in
   them come from its own server, so that server must answer. There are three exceptions, and the
   approval names each value: a value of yours that this computer has recorded differently replaces
   the server's, since OpsCrew can't tell which is newer; a planned value the server doesn't have yet
   comes from this computer, if it is yours or one OpsCrew generated; and one that is neither in the
   plan nor in this computer's record, as after `npx opscrew values unset`, is left out.

   Run it on a computer with the current passwords. If another computer has rotated one since, it
   stops before it changes anything: pull the latest files and run `npx opscrew secrets restore`.
   GitHub's secrets can't be read back, so a value set on another computer that no deploy has brought
   to the server yet is replaced by the server's: in that case, run it on that computer.
3. Once the pull request is merged, run it again: it resumes the deploys and starts one.

`npx opscrew provision --plan-only` shows all of it; it writes the generated files to your checkout
and changes nothing else. A run that stopped part way
goes on when you run it again. The move's switch and its finish are refused until the deploys have
resumed; then run the one that stopped again. Don't end the pause by hand: a deploy of the branch's
old files can start the old primary again.

#### When the app's own server held the primary

When the primary ran on the app's own server and that server failed, promote all the same. The
plan can't reach the old server, so you type its name a second time to confirm it is off. The
promotion can't point the app there at the new primary or check its health, so **the app has no
server until you move it**. When the old server is gone for good, run
`npx opscrew retarget --to <target> --server-lost app` next, which sets the app up on a new server
without the old one (see [When the old server is lost](retarget.md#when-the-old-server-is-lost)). The
app gets the database's new address there. If OpsCrew created the old server, delete it in its
provider's console first: the move is refused while the provider still has it.

When the old server answers again after the promotion, use `npx opscrew retarget --to <target>`
without that flag: it also copies what else the app stored there.

`npx opscrew provision` needs the server that failed, so the move publishes the promotion instead and
ends its pause itself:

1. Commit this computer's `opscrew/plan.yaml` and merge it into the deploy branch. The deploys stay
   paused, so merging it deploys nothing. Until the branch holds it, with every service on the server
   it runs on now, `retarget` stops before it creates a server or stores a secret: a deploy of the old
   files would start an empty database on the new server and point the app at it.
2. Run the `retarget` command above. It creates the server, opens a pull request with the deployment
   files for it and stops.
3. Merge that pull request, which deploys nothing either, and run `npx opscrew retarget` again. It
   stores the deploy secrets with the database's new address, resumes the deploys and goes on with the
   move.

**What comes from where:** the promoted database stays on its server, with its data. With
`--server-lost app`, what else was on the app's server (the app's own files, another database) comes
back from the [copy off the server](snapshots.md#an-encrypted-copy-off-the-server), or starts empty
where you say so. The files are then older than the database, so rows in it may name files that are
gone. What the old primary wrote and the standby never got is lost with the server.

Without the flag, the old primary's folder stays on the old server: `retarget` neither copies it nor
starts that database again, and `npx opscrew retarget --finish` deletes it with the server or the
app's other data there. If you want its last writes, copy the folder that the move's summary names
before you finish.

While the app also moves to another Cloudflare account, `retarget` waits for that move. End it without
the server first: `npx opscrew cloudflare move --abort --server-lost app` before its switch,
`--finish --server-lost app` after it (see
[When the app's server is lost](cloudflare-move.md#when-the-apps-server-is-lost)).

### Copying the standby again

`npx opscrew db replica rebuild` deletes the standby's data and copies the primary again. You need
it:

- **after a promotion**, to make the old primary the new standby;
- **when the slot is `lost`**: the standby fell behind further than [the limit](#the-disk-limit);
- **after a first copy that failed part way** and left files in the standby's data folder.

A whole-server restore runs it within its own plan. It is a plan you approve by its hash, with
the standby's server name typed:

```bash
npx opscrew db replica rebuild --plan-only
npx opscrew db replica rebuild --approve <hash> --confirm <the standby's server>
```

It deletes data only on the standby's server (`replica.server`), never on the primary's, and once
`deployment.replicas` records the standby, only on the server it records, as the standby or as the
stopped old primary. Unless that server holds the stopped old primary, it first
checks the database there, before any approval: it must be stopped, or a standby. One that
answers as a primary is refused, since your `opscrew/plan.yaml` may be out of date (`git pull`
brings the latest). Then it stops the database there again if it is an old primary, empties its
data folder, copies the primary, waits for it to stream and records it.

A server that was off when the promotion ended, the old primary's or another of the app's, may still
be held by that promotion, so deploys, restores and `opscrew start` refuse there. The rebuild after a
promotion ends that hold on each of the app's servers, after it made sure the old database is
stopped; its plan says so. A hold of anything else stays. For a server that doesn't answer then, run
`npx opscrew db promote` once it does and don't approve its plan: OpsCrew asks whether to end the
hold.

After a promotion away from the app's own server, the rebuild makes the app's server the standby:
`replica.server` is then `app`, which `opscrew/plan.yaml` allows only after such a promotion.

The data is deleted in place, since a small server may lack room for a second copy. For an old
primary, that includes the writes the standby never got before the promotion. To keep them, copy
the folder first. From the app's folder on that server, as `deploy`, with its database stopped:

```bash
cd /srv/apps/shop
umask 077
docker compose run --rm --no-deps -T --entrypoint tar db \
  -C /var/lib/postgresql/data -czf - . > ~/db-before-rebuild.tar.gz
```

Check that the server has room for it first (`df -h ~`), and copy the file off the server if you
need it after the rebuild. To read it later, unpack it into an empty folder and start the same
image on that folder with `--network none`.

### Upgrades

- **A new major version** (17 to 18) is refused while the database has a standby: a standby must
  run the same major version as its primary. Remove `replica` and run `npx opscrew provision`,
  upgrade, then add a new replica.
- **A newer release of the same major version**, such as one Dependabot proposes, needs nothing:
  the deploy updates the standby's server before the primary's, so the standby is never older.

A move of the database to another server (`services[].server`) or of the app to another target is
refused the same way while it has a standby: remove it first, and add a new one afterwards. The
one exception is [the app's own server after a promotion](#when-the-apps-own-server-held-the-primary):
with the old primary stopped there, the app can move.

### Removing a replica

Remove `replica` from the database in `opscrew/plan.yaml` and run `npx opscrew provision`. Its plan
says the database restarts once at the next deploy, to turn replication off. After that deploy,
`npx opscrew provision` asks you to approve dropping the standby's slot on the primary, so the
primary stops keeping changes for it, then forgets the standby. The database's data isn't touched.

When the standby runs on a server of `servers`, that server then runs nothing, which
`opscrew/plan.yaml` refuses. In the same change, either take it out of `servers`, which deletes it at that provision after your approval (see
[Removing a server](split-placement.md#removing-a-server)), or place something else on it.

## Settings for small servers

- **MySQL** gets a buffer pool of its memory limit minus about 400 MB for everything else (at least
  128 MB), the performance schema off and at most 50 connections, in a settings file next to
  `opscrew/runtime/compose.yaml`. A larger memory limit gives it a larger buffer pool.
- **MongoDB** gets a cache of half its memory limit (at least 0.25 GB), set explicitly, because
  MongoDB may not see the container's limit on its own.
  - **A replica set of one member**, which [Prisma](https://www.prisma.io/) and multi-document transactions need. OpsCrew
    turns it on for a Prisma app; for transactions without Prisma, set
    `options: { replicaSet: true }` on the service in `opscrew/plan.yaml`. The deploy sets it up
    the first time, and the address then names it.
  - **On x86 servers, MongoDB needs a CPU with AVX.** Some older servers you may already have lack
    it, and MongoDB would crash at start, so on a server you own `npx opscrew provision` checks the
    CPU first and stops with a plain message when AVX is missing.
  - **MongoDB doesn't start on Linux kernels 6.19.0 to 7.0.13**, because of a
    [known problem between the two](https://jira.mongodb.org/browse/SERVER-121912). On a server you
    own, `npx opscrew provision` and a move to it check the kernel first and stop with a plain message.
    - **To fix it**, update the kernel to 7.0.14 or newer and restart the server. The restart stops
      everything on it for a moment, other apps too.
    - **Ubuntu names its 7.0 kernels `7.0.0-<build>`**, so `uname -r` doesn't tell. The last number
      in `cat /proc/version_signature` does. The generic kernel is fine from `7.0.0-31` on: run
      `sudo apt update && sudo apt full-upgrade`, then restart. Ubuntu 26.04 needs this too when it
      hasn't had its updates.
    - **On a server OpsCrew created**, the kernel is Ubuntu 24.04's. Its standard one is 6.8, which
      is fine, but Ubuntu 24.04 also offers 7.0 kernels, and `npx opscrew provision` doesn't check
      the kernel on most of these servers. If you or your provider's image put a 7.0 kernel there,
      check it as above.
    - **In your Portainer**, OpsCrew can't see the Docker host's kernel, so check it yourself before
      you deploy an app with MongoDB. MongoDB's log says `MongoDB cannot start` when it refuses.
- **PostgreSQL and MariaDB** run with their image's defaults.

## Where the data is

On a server, each database keeps its files in `/srv/data/<app>/<name>`, for example
`/srv/data/shop/db` for PostgreSQL. The folder belongs to your app alone, so several apps on one
server never share one. In your [Portainer](https://www.portainer.io/), the data is in the named volumes of the app's stack.

Deploys never recreate a database container unless its own settings or image changed.
`npx opscrew destroy` keeps the data unless you add `--delete-data` and type the app's name.

## A database you already host elsewhere

When your app already uses a hosted database (a `mongodb+srv://` address from [MongoDB Atlas](https://www.mongodb.com/atlas),
[PlanetScale](https://planetscale.com/), [Neon](https://neon.com/) …), the interview asks whether to keep it or let OpsCrew run one on the server.
If you keep it, OpsCrew runs nothing for it: set its address in your app's production environment.

## Backups

At <!-- opscrew:generated backup-clouds -->[Hetzner Cloud](hetzner.md), [DigitalOcean](digitalocean.md), [Contabo](contabo.md), [Akamai Cloud (Linode)](linode.md), [Vultr](vultr.md) and [UpCloud](upcloud.md)<!-- /opscrew:generated -->, the provider's server
backups (on by default in prod) cover the database folders. They
copy a running server, so they are crash-consistent only: the database recovers from them as after
a power cut, and the last seconds of writes can be missing. For a copy you can restore anywhere,
dump the database from the app's folder on the server, for example:

```bash
cd /srv/apps/shop
docker compose exec -T db sh -c 'pg_dump -U "$POSTGRES_USER" "$POSTGRES_DB"' > backup.sql
docker compose exec -T mysql sh -c 'mysqldump -u root -p"$MYSQL_ROOT_PASSWORD" app' > backup.sql
docker compose exec -T mongodb sh -c 'mongodump --archive -u "$MONGO_INITDB_ROOT_USERNAME" -p "$MONGO_INITDB_ROOT_PASSWORD" --authenticationDatabase admin' > backup.archive
```

On every target, `npx opscrew snapshot` copies every database, SQLite included, and
`npx opscrew restore <id>` puts it back. Scheduled snapshots with an encrypted copy off the server
are the backup on a server you already have, in your Portainer, and at the cloud providers whose
server backups OpsCrew doesn't turn on, where no provider backs up the data: see
[Snapshots and restores](snapshots.md).

## Snapshots for a rollback

On every environment but previews, prod included, each deploy takes a snapshot of the app's data
before its release command, so that [a rollback can restore it](rollback.md#the-database): the
databases, SQLite, the other services with data, and a database on another server. The
snapshots stay in `.snapshots` in the app's folder, for example `/srv/apps/shop/.snapshots`,
readable only by the deploy user:

- [ClickHouse](https://clickhouse.com/) and [Neo4j](https://neo4j.com/) are copied too, except
  in your Portainer, each stopped for a moment at every deploy while it is copied; the services
  named in `deploy.snapshotStop` replace them (`snapshotStop: []` keeps them running, out of the
  snapshot; see [Snapshots before each release](rollback.md#snapshots-before-each-release));
- `deploy.snapshots: false` in an environment's plan turns them off there;
- `deploy.keepSnapshots` (1 to 10, default 3) says how many versions' snapshots stay. Each takes
  about as much disk as the database's data; with too little free space a deploy skips its snapshot
  with a warning.

Run `npx opscrew provision` after changing any of them. They live on the same server as the
database, so keep a copy elsewhere too: the server backups, the dumps above, or
[the encrypted copy off the server](snapshots.md#an-encrypted-copy-off-the-server).

## SQLite

A SQLite database is a file inside your app, so OpsCrew does not run a database for it. Instead:

- **The database's folder is a persistent volume.** `storage.sqlite.dir` in `opscrew/plan.yaml`
  names the folder, relative to your app (for example `storage` for [Rails](https://rubyonrails.org/) 8). It is mounted from
  the [Docker](https://www.docker.com/) volume `<app>_sqlite`, which every deploy keeps, together with SQLite's `-wal` and
  `-shm` files.
- **The folder must hold only the database**, or the volume would hide your other files from the
  app. Laravel's `database/database.sqlite` (next to the migrations) moves to `storage/database`,
  and a Prisma database inside `prisma/` (next to the schema) moves to `data`, with the app's
  variable (`DB_DATABASE`, `DATABASE_URL`) pointed at the new place. For a database anywhere else
  next to your code, such as [Django](https://www.djangoproject.com/)'s `db.sqlite3` beside `manage.py`, design stops and asks you to
  move it into a folder of its own, for example `data/app.sqlite3`.
- **Where the folder is in the image:** under the app's folder there: `/workspace` with
  [Buildpacks](https://buildpacks.io/), `/app` with [Railpack](https://railpack.com/) and with OpsCrew's Dockerfile (`/app/<folder>` for a [Node.js](https://nodejs.org/) app
  in a subfolder of the repository), and the last `WORKDIR` of your own Dockerfile.
- **Deploys stop the old version before the new one starts**, so two copies never write to the
  database at once (`deploy.strategy: recreate`). Requests wait meanwhile, so visitors see a short
  pause, not an error (see [Small servers restart the app instead](zero-downtime.md#small-servers-restart-the-app-instead)).

### Who owns the database folder

Docker gives a new volume the owner of the folder in the image. OpsCrew's Dockerfile, and the step
OpsCrew adds to Buildpacks and Railpack images, make that folder the app's own user's, so the app
can write its database. With **your own Dockerfile**, that is up to the Dockerfile: a folder it
copies as root (`COPY` without `--chown`) stays owned by root, and an app that runs as another user
cannot write to it. Give the folder to the app's user before the `USER` line, for example:

```dockerfile
RUN mkdir -p /app/storage && chown app:app /app/storage
USER app
```

### Changing the image's user later

The volume keeps the owner it got when it was created. When the image later runs as another user,
the app cannot write its database until the volume's owner changes too:

- **When you change the builder** (`app.build.builder` in `opscrew/plan.yaml`), the image's user
  changes with it: Buildpacks runs apps as `1002:1001`, Railpack as `10001:10001`, OpsCrew's
  Dockerfile as `1000:1000` (Node.js) or `10001:10001` ([Python](https://www.python.org/)). `npx opscrew design` warns you and
  prints the command for your app.
- **When you change `USER` in your own Dockerfile**, OpsCrew does not notice. Change the owner
  yourself before you deploy the new image.

When you change the builder, `npx opscrew design` prints the exact command for your app, with the
edge's [Caddy](https://caddyserver.com/) image as OpsCrew pins it (the image is already on the server and has `chown`). It has
this form, with the new user's numbers:

```bash
docker run --rm --user 0 --entrypoint chown -v <app>_sqlite:/d <the edge's Caddy image> -R <uid>:<gid> /d
```

After a change of `USER` in your own Dockerfile, use the same form with that user's numbers and the
image named in the `caddy` service of `/srv/edge/compose.yaml` on the server. In your Portainer,
design names a one-off container to run instead: the pinned Caddy image, user `0`, entrypoint
`chown`, command `-R <uid>:<gid> /d`, with the stack's volume `<stack>_sqlite` mounted at `/d`.
