// biome-ignore-all lint/suspicious/noTemplateCurlyInString: these strings are shell syntax, not JavaScript templates.
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type DeployPlan,
  DeployPlanSchema,
  type Migrations,
  type MigrationTool,
} from "@opscrew/plan-schema";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { testPlan } from "../__fixtures__/plans";
import { withBuild } from "./__fixtures__/plans";
import { fakeBin, RAILS_STATUS, runSh, shWorks, write } from "./__fixtures__/sh";
import { ALEMBIC_STEPS, migrationDown, migrationRecord, schemaRecordPath } from "./migrations";
import { switchCommands } from "./switch";

/** The digests of the earlier and the later version. */
const A = "a".repeat(64);
const B = "b".repeat(64);
const image = (hex: string) => `ghcr.io/acme/shop@sha256:${hex}`;

/** `shop` on PostgreSQL with a release command and its tool's commands, as detection writes them. */
function withMigrations(releaseCommand: string, migrations: Migrations): DeployPlan {
  const plan = testPlan();
  return DeployPlanSchema.parse({ ...plan, app: { ...plan.app, releaseCommand, migrations } });
}

/** Each tool's plan; Django and Knex run from a folder, Flask-Migrate with a quoted `FLASK_APP`. */
const PLANS: Record<MigrationTool, DeployPlan> = {
  rails: withMigrations("bin/rails db:migrate", {
    tool: "rails",
    status: RAILS_STATUS,
    down: "bin/rails db:migrate VERSION={version}",
  }),
  django: withMigrations("cd web && python manage.py migrate --noinput", {
    tool: "django",
    status: "cd web && python manage.py showmigrations --plan",
    down: "cd web && python manage.py migrate {app} {name} --noinput",
  }),
  alembic: withMigrations("alembic upgrade head", {
    tool: "alembic",
    status: "alembic current",
    down: "alembic downgrade {version}",
  }),
  "flask-migrate": withMigrations("FLASK_APP='shop:create_app()' flask db upgrade", {
    tool: "flask-migrate",
    status: "FLASK_APP='shop:create_app()' flask db current",
    down: "FLASK_APP='shop:create_app()' flask db downgrade {version}",
  }),
  knex: withMigrations("cd api && npx knex migrate:latest", {
    tool: "knex",
    status: "cd api && npx knex migrate:list",
    down: "cd api && npx knex migrate:down",
  }),
  sequelize: withMigrations("npx sequelize-cli db:migrate", {
    tool: "sequelize",
    status: "npx sequelize-cli db:migrate:status",
    down: "npx sequelize-cli db:migrate:undo",
  }),
  typeorm: withMigrations("npx typeorm migration:run -d dist/data-source.js", {
    tool: "typeorm",
    status: "npx typeorm migration:show -d dist/data-source.js",
    down: "npx typeorm migration:revert -d dist/data-source.js",
  }),
  laravel: withMigrations("php artisan migrate --force", {
    tool: "laravel",
    status: "php artisan migrate:status",
    down: "php artisan migrate:rollback --step={count} --force",
  }),
};

/**
 * Each tool's status output as the tools print it in a container without a terminal (checked on
 * Docker by migrations.docker.test.ts), and the record OpsCrew writes from it.
 */
const STATUS: [string, MigrationTool, string, string][] = [
  [
    "Rails",
    "rails",
    "database: primary\nCurrent version: 20261106000000\n",
    "version=20261106000000\n",
  ],
  ["Rails before any migration", "rails", "database: primary\nCurrent version: 0\n", "version=0\n"],
  [
    "Rails with several databases, one before any migration",
    "rails",
    "database: primary\nCurrent version: 20261106000000\ndatabase: queue\nCurrent version: 20261101000000\ndatabase: cache\nCurrent version: 0\n",
    "database=primary 20261106000000\ndatabase=queue 20261101000000\ndatabase=cache 0\n",
  ],
  ["Alembic", "alembic", "7c9d1e2f3a4b (head)\n", "version=7c9d1e2f3a4b\n"],
  ["Alembic before any migration", "alembic", "", "version=base\n"],
  [
    "Alembic with several heads (sorted and deduplicated)",
    "alembic",
    "6f5e4d3c2b1a (head)\n1a2b3c4d5e6f (head)\n6f5e4d3c2b1a (head)\n",
    "version=1a2b3c4d5e6f\nversion=6f5e4d3c2b1a\n",
  ],
  [
    "Alembic with heads that look like numbers (sorted as text)",
    "alembic",
    "9 (head)\n10 (head)\n",
    "version=10\nversion=9\n",
  ],
  [
    "Alembic with a head that isn't one now and a branch point",
    "alembic",
    "visits2\naudit1 (branchpoint)\n",
    "version=audit1\nversion=visits2\n",
  ],
  [
    "Alembic with a revision of its own naming",
    "alembic",
    "\nshop-0002.note:v2 (head)\n\n",
    "version=shop-0002.note:v2\n",
  ],
  ["Flask-Migrate", "flask-migrate", "8a7b6c5d4e3f (head)\n", "version=8a7b6c5d4e3f\n"],
  [
    "Flask-Migrate with several heads (sorted)",
    "flask-migrate",
    "z9y8x7w6v5u4 (head)\na1b2c3d4e5f6 (head)\n",
    "version=a1b2c3d4e5f6\nversion=z9y8x7w6v5u4\n",
  ],
  [
    "Django",
    "django",
    [
      "[X]  contenttypes.0001_initial",
      "[X]  auth.0001_initial",
      "[X]  contenttypes.0002_remove_content_type_name",
      "[X]  auth.0002_alter_permission_name_max_length",
      "[X]  visits.0001_initial",
      "[X]  sessions.0001_initial",
      "[X]  visits.0002_visit_note",
      "[ ]  visits.0003_visit_tags",
      "",
    ].join("\n"),
    [
      "app=contenttypes 0002_remove_content_type_name",
      "app=auth 0002_alter_permission_name_max_length",
      "app=sessions 0001_initial",
      "app=visits 0002_visit_note",
      "",
    ].join("\n"),
  ],
  [
    "Knex",
    "knex",
    "Found 2 Completed Migration file/files.\n20261014073237_create_visits.js\n20261106000000_add_note_to_visits.js\nNo Pending Migration files Found.\n\n",
    "count=2\n",
  ],
  [
    "Knex before any migration",
    "knex",
    "No Completed Migration files Found.\nFound 1 Pending Migration file/files.\n20261014073237_create_visits.js\n\n",
    "count=0\n",
  ],
  [
    "sequelize-cli",
    "sequelize",
    '\nSequelize CLI [Node: 24.22.1, CLI: 6.6.3, ORM: 6.37.7]\n\nLoaded configuration file "config/config.json".\nUsing environment "production".\nup 20261101000000-create-visits.js\nup 20261106000000-add-note-to-visits.js\ndown 20261107000000-add-tags.js\n',
    "count=2\n",
  ],
  [
    "TypeORM",
    "typeorm",
    "[X] 1 CreateVisits1791963402636\n[X] 2 AddNoteToVisits1791963402637\n[ ] AddTags1791963402638\n",
    "count=2\n",
  ],
  [
    "Laravel",
    "laravel",
    [
      "",
      "  Migration name .............................................. Batch / Status  ",
      "  0001_01_01_000000_create_users_table ............................... [1] Ran  ",
      "  0001_01_01_000001_create_cache_table ............................... [1] Ran  ",
      "  0001_01_01_000002_create_jobs_table ................................ [1] Ran  ",
      "  2026_11_06_000000_add_note_to_users_table .......................... [2] Ran  ",
      "  2026_11_07_000000_add_tags_to_users_table .......................... Pending  ",
      "",
    ].join("\n"),
    "count=4\n",
  ],
  [
    "Laravel before any migration ran",
    "laravel",
    [
      "",
      "  Migration name .............................................. Batch / Status  ",
      "  0001_01_01_000000_create_users_table ............................... Pending  ",
      "",
    ].join("\n"),
    "count=0\n",
  ],
];

/**
 * The fake `docker`: logs each call with the image the Compose file would run (`APP_IMAGE`), then
 * runs the last argument, the one-off's `sh -c` script, in $WORK/container with the fake tools.
 */
const FAKE_DOCKER = [
  "#!/bin/sh",
  'echo "docker $* | APP_IMAGE=$APP_IMAGE" >> "$WORK/docker.log"',
  'for last in "$@"; do :; done',
  'tools="$(cd "$WORK/tools/bin" && pwd)"',
  'cd "$WORK/container" && PATH="$tools:$PATH" exec sh -c "$last"',
].join("\n");

/**
 * Every migration tool (`npx`, `python`, `alembic`, `flask`, `php`, `bin/rails`): logs its words,
 * `FLASK_APP` and its folder in $WORK/tools.log; for its k-th status command, prints
 * $WORK/status.<k> when the test wrote one, else $WORK/status.out when the test wrote one, and
 * else (or for a migration) a row of the database, as a migration's output can; prints another row
 * on stderr; exits 1 when its words hold FAIL_ON, and else TOOL_FAIL (default 0).
 */
const FAKE_TOOL = [
  "#!/bin/sh",
  'echo "$(basename "$0") $*${FLASK_APP:+ FLASK_APP=$FLASK_APP} in .${PWD#"$(cd "$WORK/container" && pwd)"}" >> "$WORK/tools.log"',
  "words='(^| )(runner|showmigrations|current|migrate:list|db:migrate:status|migrate:status|migration:show)( |$)'",
  'k=""; if printf \'%s\\n\' "$*" | grep -qE "$words"; then k="$(grep -cE "$words" "$WORK/tools.log")"; fi',
  'if [ -n "$k" ] && [ -f "$WORK/status.$k" ]; then cat "$WORK/status.$k"; elif [ -n "$k" ] && [ -f "$WORK/status.out" ]; then cat "$WORK/status.out"; else echo "migrated $SECRET_ROW"; fi',
  'echo "the tool read $SECRET_ROW" >&2',
  'if [ -n "${FAIL_ON:-}" ]; then case "$*" in *"$FAIL_ON"*) exit 1 ;; esac; fi',
  'exit "${TOOL_FAIL:-0}"',
].join("\n");

const SECRET_ROW = "row-value-from-the-database";

/**
 * Each tool's status output once its down migrations ran in the tests below: the earlier
 * version's record there (for Django and Rails with several databases, a state other than the
 * running version's), as a down migration that did its work leaves.
 */
const AFTER: Record<MigrationTool, string> = {
  rails: "database: primary\nCurrent version: 20261101000000\n",
  django: "[X]  contenttypes.0002_remove_content_type_name\n[X]  visits.0001_initial\n",
  alembic: "",
  "flask-migrate": "3f1c2b4a5d6e (head)\n",
  knex: "Found 1 Completed Migration file/files.\n",
  sequelize: "up 20261101-create-visits.js\ndown 20261102-add-note.js\n",
  typeorm: "[ ] CreateVisits1791963402636\n[ ] AddNoteToVisits1791963402637\n",
  laravel: [
    "  Migration name .............................................. Batch / Status  ",
    "  0001_01_01_000000_create_users_table ............................... [1] Ran  ",
    "  0001_01_01_000001_create_cache_table ............................... [1] Ran  ",
    "  0001_01_01_000002_create_jobs_table ................................ [1] Ran  ",
    "  2026_11_06_000000_add_note_to_users_table .......................... Pending  ",
    "",
  ].join("\n"),
};

let work = "";
const at = (name: string) => `${work}/app/${name}`;
const read = (name: string) => (existsSync(at(name)) ? readFileSync(at(name), "utf8") : undefined);
const lines = (file: string) =>
  existsSync(`${work}/${file}`)
    ? readFileSync(`${work}/${file}`, "utf8").split("\n").filter(Boolean)
    : [];
const records = () => (existsSync(at(".schema")) ? readdirSync(at(".schema")).sort() : []);
const mode = (name: string) => (statSync(at(name)).mode & 0o777).toString(8);
const windows = process.platform === "win32";

/** Runs `script` as the workflow does: piped to `sh -s` with `image` as `$1`, the fakes first. */
function run(script: readonly string[], ref: string, env: Record<string, string> = {}) {
  return runSh(script, [ref], { WORK: work, SECRET_ROW, ...env });
}

/** The deploy's lines after the release command: the record, as `switchCommands` places it. */
function deploy(plan: DeployPlan, ref = image(B), env: Record<string, string> = {}) {
  const script = [
    "set -eu",
    'cd "$WORK/app"',
    'export APP_IMAGE="$1"',
    "if true; then",
    ...migrationRecord(plan).map((line) => `  ${line}`),
    "fi",
    "echo deployed",
  ];
  return run(script, ref, env);
}

/**
 * The rollback from B to A's database step, as `switchCommands` runs the down migrations
 * (`fragment`, the plan's {@link migrationDown} by default): in a subshell inside an `if`
 * condition, with `$target` and `$running`, `APP_IMAGE` the earlier version's and `.env` naming
 * the running one.
 */
function rollback(
  plan: DeployPlan,
  env: Record<string, string> = {},
  fragment = migrationDown(plan, migrationsOf(plan)),
) {
  write(at(".env"), `APP_IMAGE=${image(B)}\n`);
  const script = [
    "set -eu",
    'cd "$WORK/app"',
    'export APP_IMAGE="$1"',
    `target=${A}`,
    `running=${B}`,
    "if ! (",
    ...fragment.map((line) => `        ${line}`),
    "      ); then echo 'the step failed'; exit 1; fi",
    "echo 'the step finished'",
  ];
  return run(script, image(A), env);
}

/** `plan's` `app.migrations`, which every plan the down step runs for has. */
function migrationsOf(plan: DeployPlan): Migrations {
  const { migrations } = plan.app;
  if (migrations === undefined) throw new Error("The test plan has no app.migrations.");
  return migrations;
}

/** The records of A, the version rolled back to, and B, the running one; `undefined` leaves one out. */
function recorded(was: string | undefined, now: string | undefined): void {
  if (was !== undefined) write(at(schemaRecordPath(A)), was);
  if (now !== undefined) write(at(schemaRecordPath(B)), now);
}

describe.skipIf(!shWorks())("the migrations' record and down step", { timeout: 180_000 }, () => {
  beforeEach(() => {
    work = mkdtempSync(join(tmpdir(), "opscrew-migrations-")).replaceAll("\\", "/");
    fakeBin(work, { docker: FAKE_DOCKER });
    const tools = ["npx", "python", "alembic", "flask", "php"];
    fakeBin(`${work}/tools`, Object.fromEntries(tools.map((tool) => [tool, FAKE_TOOL])));
    fakeBin(`${work}/container`, { rails: FAKE_TOOL });
    mkdirSync(`${work}/container/web`, { recursive: true });
    mkdirSync(`${work}/container/api`, { recursive: true });
    // Model the release command, which writes this file under umask 077.
    write(at("release.log"), "the release command's output\n");
    chmodSync(at("release.log"), 0o600);
  });
  afterEach(() => rmSync(work, { recursive: true, force: true }));

  describe("at a deploy", () => {
    it.each(STATUS)("records %s's real status output", (_name, tool, output, record) => {
      write(`${work}/status.out`, output);
      const result = deploy(PLANS[tool]);
      expect(result.status, result.output).toBe(0);
      expect(result.output).toBe("deployed\n");
      expect(read(schemaRecordPath(B))).toBe(record);
      const status = PLANS[tool].app.migrations?.status ?? "";
      expect(lines("docker.log")).toEqual([
        `docker compose run --rm --no-deps -T release sh -c ${status} | APP_IMAGE=${image(B)}`,
      ]);
    });

    it("keeps the tool's errors in release.log, after the release command's output, and prints nothing of them", () => {
      write(`${work}/status.out`, "Found 1 Completed Migration file/files.\n");
      const result = deploy(PLANS.knex);
      expect(result.output).toBe("deployed\n");
      expect(lines("tools.log")).toEqual(["npx knex migrate:list in ./api"]);
      expect(read("release.log")).toBe(
        `the release command's output\nthe tool read ${SECRET_ROW}\n`,
      );
      if (!windows) {
        expect(mode(".schema")).toBe("700");
        expect(mode(schemaRecordPath(B))).toBe("600");
      }
    });

    it("keeps the newest 20 records", () => {
      const old = Array.from({ length: 25 }, (_, i) => i.toString(16).padStart(64, "0"));
      old.forEach((hex, i) => {
        write(at(schemaRecordPath(hex)), "count=1\n");
        const time = 1_790_000_000 + i * 60;
        utimesSync(at(schemaRecordPath(hex)), time, time);
      });
      write(`${work}/status.out`, "Found 2 Completed Migration file/files.\n");
      expect(deploy(PLANS.knex).status).toBe(0);
      expect(records()).toEqual([...old.slice(6), B].sort());
    });

    it("rewrites the record of a version deployed again", () => {
      write(at(schemaRecordPath(B)), "count=1\n");
      write(`${work}/status.out`, "Found 2 Completed Migration file/files.\n");
      expect(deploy(PLANS.knex).status).toBe(0);
      expect(read(schemaRecordPath(B))).toBe("count=2\n");
    });

    it.each<[string, MigrationTool, Record<string, string>, string]>([
      [
        "the status command fails",
        "knex",
        { TOOL_FAIL: "1" },
        "Found 2 Completed Migration file/files.\n",
      ],
      ["Knex's output is unknown", "knex", {}, `Error: ${SECRET_ROW}\n`],
      ["Alembic's output is unknown", "alembic", {}, `Traceback: ${SECRET_ROW}\n`],
      [
        "Alembic prints an error line after its revision",
        "alembic",
        {},
        `7c9d1e2f3a4b (head)\nERROR [alembic.util.messaging] ${SECRET_ROW}\n`,
      ],
      [
        "Laravel shows its heading but no migration",
        "laravel",
        {},
        "\n  Migration name .............................................. Batch / Status  \n\n",
      ],
      [
        "Rails names a database OpsCrew won't put in a command",
        "rails",
        {},
        "database: primary\nCurrent version: 20261106000000\ndatabase: $(touch pwned)\nCurrent version: 20261101000000\n",
      ],
      [
        "Rails shows several versions without their databases",
        "rails",
        {},
        "Current version: 20261106000000\nCurrent version: 20261101000000\n",
      ],
    ])("only warns, with no record, when %s", (_name, tool, env, output) => {
      write(at(schemaRecordPath(B)), "count=1\n");
      write(`${work}/status.out`, output);
      const result = deploy(PLANS[tool], image(B), env);
      expect(result.status, result.output).toBe(0);
      expect(result.output).toContain(
        "::warning::OpsCrew could not record which database migrations this version has (app.migrations.status in opscrew/plan.yaml failed, or printed nothing OpsCrew can read), so a rollback from this version can't migrate the database down.",
      );
      expect(result.output).toMatch(
        /The command's errors are on the server in \S+\/app\/release\.log \(opscrew\/RUNBOOK\.md has the SSH command\)\.\n/,
      );
      expect(result.output).toMatch(/deployed\n$/);
      expect(result.output).not.toContain(SECRET_ROW);
      expect(records()).toEqual([]);
    });

    it.each<[string, MigrationTool, string, string]>([
      [
        "Alembic with several heads",
        "alembic",
        "6f5e4d3c2b1a (head)\n1a2b3c4d5e6f (head)\n",
        "version=1a2b3c4d5e6f\nversion=6f5e4d3c2b1a\n",
      ],
      [
        "Flask-Migrate with several heads",
        "flask-migrate",
        "6f5e4d3c2b1a (head)\n1a2b3c4d5e6f (head)\n",
        "version=1a2b3c4d5e6f\nversion=6f5e4d3c2b1a\n",
      ],
    ])("records all sorted heads without warning for %s (073)", (_name, tool, output, expected) => {
      write(`${work}/status.out`, output);
      const result = deploy(PLANS[tool]);
      expect(result.status, result.output).toBe(0);
      expect(result.output).not.toContain("::warning::");
      expect(result.output).toMatch(/deployed\n$/);
      expect(read(schemaRecordPath(B))).toBe(expected);
    });

    it("is not in a preview's start script, whose rollbacks never change the data", () => {
      const script = (o?: { preview: boolean }) =>
        switchCommands(PLANS.knex, [], undefined, o).join("\n");
      expect(script()).toContain("schema_hex");
      expect(script({ preview: true })).not.toContain("schema_hex");
      expect(script({ preview: true })).not.toContain("migrate:list");
    });

    it("records nothing for an image built on this computer, which has no digest", () => {
      const result = deploy(PLANS.knex, "opscrew-local/shop:0123456789ab");
      expect(result.output).toBe("deployed\n");
      expect(lines("docker.log")).toEqual([]);
      expect(existsSync(at(".schema"))).toBe(false);
    });
  });

  describe("at a rollback", () => {
    it.each<[string, MigrationTool, string, string, string[], string?]>([
      [
        "Rails to the earlier version",
        "rails",
        "version=20261101000000\n",
        "version=20261106000000\n",
        ["rails db:migrate VERSION=20261101000000 in ."],
      ],
      [
        "Rails to before any migration",
        "rails",
        "version=0\n",
        "version=20261106000000\n",
        ["rails db:migrate VERSION=0 in ."],
        "database: primary\nCurrent version: 0\n",
      ],
      [
        "Rails per database, newest first, VERSION=0 for a database the earlier version lacks",
        "rails",
        "database=primary 20261101000000\ndatabase=cache 20261102000000\n",
        "database=primary 20261106000000\ndatabase=cache 20261107000000\ndatabase=queue 20261105000000\n",
        [
          "rails db:migrate:queue VERSION=0 in .",
          "rails db:migrate:cache VERSION=20261102000000 in .",
          "rails db:migrate:primary VERSION=20261101000000 in .",
        ],
      ],
      [
        "Rails per database, leaving one already there and one the running version lacks",
        "rails",
        "database=primary 20261101000000\ndatabase=legacy 20261001000000\ndatabase=queue 20261102000000\n",
        "database=primary 20261106000000\ndatabase=queue 20261102000000\n",
        ["rails db:migrate:primary VERSION=20261101000000 in ."],
      ],
      [
        "Alembic to before any migration",
        "alembic",
        "version=base\n",
        "version=7c9d1e2f3a4b\n",
        ["alembic downgrade base in ."],
      ],
      [
        "Alembic multi-head to before any migration",
        "alembic",
        "version=base\n",
        "version=1a2b3c4d5e6f\nversion=6f5e4d3c2b1a\n",
        ["alembic downgrade base in ."],
        "",
      ],
      [
        "Alembic multi-head with only one branch upgraded leaves the unchanged branch alone",
        "alembic",
        "version=a100\nversion=b100\n",
        "version=a200\nversion=b100\n",
        ["alembic downgrade a100 in ."],
        "a100 (head)\nb100 (head)\n",
      ],
      [
        "Alembic multi-head with both branches upgraded downgrades both target revisions",
        "alembic",
        "version=a100\nversion=b100\n",
        "version=a200\nversion=b200\n",
        ["alembic downgrade a100 in .", "alembic downgrade b100 in ."],
        "b100 (head)\na100 (head)\n",
      ],
      [
        "Alembic with heads that look like numbers",
        "alembic",
        "version=10\nversion=9\n",
        "version=11\nversion=9\n",
        ["alembic downgrade 10 in ."],
        "9 (head)\n10 (head)\n",
      ],
      [
        "Flask-Migrate with its FLASK_APP",
        "flask-migrate",
        "version=3f1c2b4a5d6e\n",
        "version=8a7b6c5d4e3f\n",
        ["flask db downgrade 3f1c2b4a5d6e FLASK_APP=shop:create_app() in ."],
      ],
      [
        "Knex once per migration, each from its folder",
        "knex",
        "count=1\n",
        "count=3\n",
        ["npx knex migrate:down in ./api", "npx knex migrate:down in ./api"],
      ],
      [
        "sequelize-cli once",
        "sequelize",
        "count=1\n",
        "count=2\n",
        ["npx sequelize-cli db:migrate:undo in ."],
      ],
      [
        "TypeORM down to none",
        "typeorm",
        "count=0\n",
        "count=2\n",
        [
          "npx typeorm migration:revert -d dist/data-source.js in .",
          "npx typeorm migration:revert -d dist/data-source.js in .",
        ],
      ],
      [
        "Laravel with --step",
        "laravel",
        "count=3\n",
        "count=5\n",
        ["php artisan migrate:rollback --step=2 --force in ."],
      ],
      [
        "Django per app, newest first, zero for an app the earlier version lacks",
        "django",
        "app=contenttypes 0002_remove_content_type_name\napp=visits 0001_initial\n",
        "app=contenttypes 0002_remove_content_type_name\napp=sessions 0001_initial\napp=visits 0002_visit_note\n",
        [
          "python manage.py migrate visits 0001_initial --noinput in ./web",
          "python manage.py migrate sessions zero --noinput in ./web",
        ],
      ],
    ])(
      "migrates %s in a one-off of the running image, then checks the result with the status in a second one",
      (_name, tool, was, now, calls, after) => {
        // Exercise creation by rollback itself, independent of the prior release file.
        rmSync(at("release.log"));
        recorded(was, now);
        write(`${work}/status.out`, after ?? AFTER[tool]);
        const result = rollback(PLANS[tool]);
        expect(result.status, result.output).toBe(0);
        // The down migrations, then the status that shows they changed the database.
        expect(lines("tools.log").slice(0, calls.length)).toEqual(calls);
        expect(lines("tools.log")).toHaveLength(calls.length + 1);
        const docker = lines("docker.log");
        expect(docker).toHaveLength(2);
        const status = PLANS[tool].app.migrations?.status ?? "";
        expect(docker[1]).toBe(
          `docker compose run --rm --no-deps -T release sh -c ${status} | APP_IMAGE=${image(B)}`,
        );
        expect(docker[0]).toMatch(/^docker compose run --rm --no-deps -T release sh -c /);
        expect(docker[0]).toMatch(new RegExp(`\\| APP_IMAGE=${image(B).replace(/[.]/g, "\\.")}$`));
        expect(result.output).toBe(
          `OpsCrew migrated the database down with ${tool} to the migrations of the version rolled back to.\nthe step finished\n`,
        );
        expect(read("release.log")).toContain(`migrated ${SECRET_ROW}`);
        expect(read("release.log")).toContain(`the tool read ${SECRET_ROW}`);
        if (!windows) expect(mode("release.log")).toBe("600");
      },
    );

    it.each<[MigrationTool, string, string]>([
      ["rails", "version=20261101000000\n", "version=20261101000000\n"],
      [
        "rails",
        "database=primary 20261101000000\ndatabase=queue 0\n",
        "database=primary 20261101000000\ndatabase=queue 0\n",
      ],
      ["knex", "count=2\n", "count=2\n"],
      ["laravel", "count=3\n", "count=3\n"],
      ["alembic", "version=base\n", "version=base\n"],
      ["alembic", "version=a100\nversion=b100\n", "version=a100\nversion=b100\n"],
      [
        "django",
        "app=contenttypes 0002_remove_content_type_name\napp=visits 0001_initial\n",
        "app=visits 0001_initial\napp=contenttypes 0002_remove_content_type_name\n",
      ],
    ])("has nothing to do for %s when the records match", (tool, was, now) => {
      recorded(was, now);
      const result = rollback(PLANS[tool]);
      expect(result.status, result.output).toBe(0);
      expect(result.output).toContain(
        "The database already has the migrations of the version rolled back to: there is nothing to migrate down.",
      );
      expect(lines("docker.log")).toEqual([]);
    });

    it.each<[string, MigrationTool, string | undefined, string | undefined, string]>([
      [
        "the earlier version's record is missing",
        "rails",
        undefined,
        "version=20261106000000\n",
        "::error::The server holds no record of the migrations of the version running now or of the version rolled back to (in .schema), so OpsCrew can't tell which to undo and nothing was migrated down.",
      ],
      [
        "the running version's record is missing",
        "knex",
        "count=1\n",
        undefined,
        "::error::The server holds no record of the migrations",
      ],
      [
        "the count grew going back",
        "knex",
        "count=3\n",
        "count=2\n",
        "::error::The version rolled back to has more migrations applied than the version running now (their records in .schema on the server), so migrating down can't reach its schema and nothing was migrated down.",
      ],
      ["Laravel's count grew", "laravel", "count=5\n", "count=4\n", "has more migrations applied"],
      [
        "a version would run a command",
        "rails",
        "version=$(touch pwned)\n",
        "version=20261106000000\n",
        "::error::A migration record in .schema on the server holds a value OpsCrew won't put in a command, so nothing was migrated down.",
      ],
      [
        "a version is empty",
        "alembic",
        "version=\n",
        "version=7c9d1e2f3a4b\n",
        "holds a value OpsCrew won't put in a command",
      ],
      [
        "the record holds two versions for Rails",
        "rails",
        "version=20261101000000\nversion=20261102000000\n",
        "version=20261106000000\n",
        "holds a value OpsCrew won't put in a command",
      ],
      [
        "an Alembic multi-head record holds a malformed line",
        "alembic",
        "version=1a2b3c\nnot-a-version\n",
        "version=7c9d1e2f3a4b\n",
        "holds a value OpsCrew won't put in a command",
      ],
      [
        "a count is not a number",
        "sequelize",
        "count=1\n",
        "count=2;x\n",
        "holds a value OpsCrew won't put in a command",
      ],
      [
        "a Django migration would run a command",
        "django",
        "app=visits 0001_initial;touch pwned\n",
        "app=visits 0002_visit_note\n",
        "holds a value OpsCrew won't put in a command",
      ],
      [
        "a Django line has no migration",
        "django",
        "app=visits 0001_initial\n",
        "app=visits\n",
        "holds a value OpsCrew won't put in a command",
      ],
      [
        "a Rails database name would run a command",
        "rails",
        "database=primary;touch$IFS-pwned 20261101000000\ndatabase=queue 0\n",
        "database=primary 20261106000000\ndatabase=queue 20261102000000\n",
        "holds a value OpsCrew won't put in a command",
      ],
      [
        "a Rails database line has no version",
        "rails",
        "database=primary 20261101000000\ndatabase=queue 0\n",
        "database=primary 20261106000000\ndatabase=queue\n",
        "holds a value OpsCrew won't put in a command",
      ],
      [
        "Rails records one database for the earlier version and several for the running one",
        "rails",
        "version=20261101000000\n",
        "database=primary 20261106000000\ndatabase=queue 20261102000000\n",
        "::error::The version rolled back to and the version running now record a different number of databases (their records in .schema on the server), so OpsCrew can't tell which to undo and nothing was migrated down.",
      ],
      [
        "Rails records several databases for the earlier version and one for the running one",
        "rails",
        "database=primary 20261101000000\ndatabase=queue 20261102000000\n",
        "version=20261106000000\n",
        "record a different number of databases",
      ],
    ])("changes nothing when %s", (_name, tool, was, now, message) => {
      recorded(was, now);
      const result = rollback(PLANS[tool]);
      expect(result.status).toBe(1);
      expect(result.output).toContain(message);
      expect(result.output).toMatch(/the step failed\n$/);
      expect(lines("docker.log")).toEqual([]);
      expect(lines("tools.log")).toEqual([]);
      expect(existsSync(`${work}/app/pwned`)).toBe(false);
      expect(existsSync(`${work}/container/pwned`)).toBe(false);
    });

    it.each([
      "bin/rails db:migrate:primary VERSION={version}",
      "bin/rails shop_db:migrate VERSION={version}",
    ])(
      "changes nothing for several Rails databases when down is %s, with no db:migrate word to point at each",
      (down) => {
        recorded(
          "database=primary 20261101000000\ndatabase=queue 0\n",
          "database=primary 20261106000000\ndatabase=queue 20261102000000\n",
        );
        const plan = withMigrations("bin/rails db:migrate", {
          tool: "rails",
          status: RAILS_STATUS,
          down,
        });
        const result = rollback(plan);
        expect(result.status).toBe(1);
        expect(result.output).toBe(
          "::error::The app has several databases, and app.migrations.down in opscrew/plan.yaml has no `db:migrate ` for OpsCrew to turn into each database's `db:migrate:<name>`, so nothing was migrated down.\nthe step failed\n",
        );
        expect(lines("docker.log")).toEqual([]);
        expect(lines("tools.log")).toEqual([]);
      },
    );

    it("fails when the down migrations fail, naming their log and printing none of it", () => {
      recorded("count=1\n", "count=2\n");
      const result = rollback(PLANS.knex, { TOOL_FAIL: "1" });
      expect(result.status).toBe(1);
      expect(result.output).toMatch(
        /^::error::The down migrations with knex failed\. Their output stays on the server in \S+\/app\/release\.log \(it can quote data from the database, so it is not printed here; opscrew\/RUNBOOK\.md has the SSH command\)\.\nthe step failed\n$/,
      );
      expect(read("release.log")).toContain(`the tool read ${SECRET_ROW}`);
    });

    it("never says down migrations ran that left the database as it was, or whose result it can't read", () => {
      recorded("count=3\n", "count=5\n");
      // Five migrations ran, as the running version's record says: the down undid none.
      const unchanged = `${AFTER.laravel.replace("Pending", "[2] Ran")}  2026_11_07_000000_add_tags_to_users_table .......................... [2] Ran  \n`;
      for (const [after, said] of [
        [
          unchanged,
          "::error::The down migrations with laravel finished, but the database still has the migrations of the version running now, so they changed nothing. Check app.migrations.down in opscrew/plan.yaml; its output stays on the server in",
        ],
        [
          "nothing a status shows\n",
          "::error::The down migrations with laravel finished, but app.migrations.status in opscrew/plan.yaml then printed nothing OpsCrew can read, so OpsCrew can't tell that they migrated anything. Their output stays on the server in",
        ],
      ] as const) {
        write(`${work}/status.out`, after);
        const result = rollback(PLANS.laravel);
        expect(result.status, result.output).toBe(1);
        expect(result.output).toContain(said);
        expect(result.output).not.toContain("OpsCrew migrated the database down");
        expect(result.output).not.toContain(SECRET_ROW);
      }
    });

    it.each(["railpack", "buildpacks"] as const)(
      "runs the status and the down migrations as one string in a %s image, whose entrypoint has its own shell",
      (builder) => {
        const plan = withBuild(PLANS.laravel, builder, { language: "php", version: "8.5" });
        write(`${work}/status.out`, AFTER.laravel);
        expect(deploy(plan).status).toBe(0);
        recorded("count=3\n", "count=5\n");
        const result = rollback(plan);
        expect(result.status, result.output).toBe(0);
        expect(lines("docker.log")).toEqual([
          `docker compose run --rm --no-deps -T release php artisan migrate:status | APP_IMAGE=${image(B)}`,
          `docker compose run --rm --no-deps -T release php artisan migrate:rollback --step=2 --force | APP_IMAGE=${image(B)}`,
          `docker compose run --rm --no-deps -T release php artisan migrate:status | APP_IMAGE=${image(B)}`,
        ]);
      },
    );

    it.each<[string, MigrationTool, string, string, string]>([
      ["Knex", "knex", "count=1\n", "count=3\n", "Found 2 Completed Migration files.\n"],
      ["Laravel", "laravel", "count=3\n", "count=5\n", AFTER.laravel.replace("Pending", "[2] Ran")],
      [
        "Alembic with one of two branches taken below its earlier head",
        "alembic",
        "version=a100\nversion=b100\n",
        "version=a200\nversion=b200\n",
        "a100 (head)\n",
      ],
      [
        "Alembic with one of two branches not reverted",
        "alembic",
        "version=a100\nversion=b100\n",
        "version=a200\nversion=b200\n",
        "a100 (head)\nb200 (head)\n",
      ],
      [
        "Rails with one database",
        "rails",
        "version=20261101000000\n",
        "version=20261106000000\n",
        "database: primary\nCurrent version: 20261104000000\n",
      ],
    ])(
      "refuses %s's down migrations that went only part of the way",
      (_name, tool, was, now, after) => {
        recorded(was, now);
        write(`${work}/status.out`, after);
        const result = rollback(PLANS[tool]);
        expect(result.status, result.output).toBe(1);
        expect(result.output).toContain(
          `::error::The down migrations with ${tool} finished, but the database isn't at the migrations of the version rolled back to (its record in .schema on the server), so that version would start on another schema. Check app.migrations.down in opscrew/plan.yaml; its output stays on the server in`,
        );
        expect(result.output).not.toContain("OpsCrew migrated the database down");
      },
    );

    it("migrates Alembic's earlier heads down, then a branch the running version added one migration at a time (073)", () => {
      recorded("version=a100\n", "version=a200\nversion=c100\n");
      write(`${work}/status.out`, "a100 (head)\nc100 (head)\n");
      write(`${work}/status.2`, "a100 (head)\n");
      const result = rollback(PLANS.alembic);
      expect(result.status, result.output).toBe(0);
      expect(result.output).toContain("OpsCrew migrated the database down with alembic");
      expect(lines("tools.log")).toEqual([
        "alembic downgrade a100 in .",
        "alembic current in .",
        "alembic downgrade c100@-1 in .",
        "alembic current in .",
      ]);
    });

    it("steps a branch forked from an earlier revision down until the heads are the earlier version's exactly (073)", () => {
      // c3 follows c2 and c1, which starts from a revision before a100: `c3@base` would undo a100.
      recorded("version=a100\n", "version=a200\nversion=c3\n");
      write(`${work}/status.out`, "a100 (head)\nc3 (head)\n");
      write(`${work}/status.2`, "a100 (head)\nc2 (head)\n");
      write(`${work}/status.3`, "a100 (head)\nc1 (head)\n");
      write(`${work}/status.4`, "a100 (head)\n");
      const result = rollback(PLANS.alembic);
      expect(result.status, result.output).toBe(0);
      expect(result.output).toBe(
        "OpsCrew migrated the database down with alembic to the migrations of the version rolled back to.\nthe step finished\n",
      );
      expect(lines("tools.log")).toEqual([
        "alembic downgrade a100 in .",
        "alembic current in .",
        "alembic downgrade c3@-1 in .",
        "alembic current in .",
        "alembic downgrade c2@-1 in .",
        "alembic current in .",
        "alembic downgrade c1@-1 in .",
        "alembic current in .",
      ]);
    });

    it("steps the branches the running version only added down together, from the first down (073)", () => {
      recorded("version=a100\n", "version=a100\nversion=c100\nversion=d200\n");
      write(`${work}/status.1`, "a100 (head)\nd100 (head)\n");
      write(`${work}/status.2`, "a100 (head)\n");
      const result = rollback(PLANS.alembic);
      expect(result.status, result.output).toBe(0);
      expect(result.output).toContain("OpsCrew migrated the database down with alembic");
      expect(lines("tools.log")).toEqual([
        "alembic downgrade c100@-1 in .",
        "alembic downgrade d200@-1 in .",
        "alembic current in .",
        "alembic downgrade d100@-1 in .",
        "alembic current in .",
      ]);
    });

    it("migrates Flask-Migrate's earlier heads down, then a branch the running version added one migration at a time (073)", () => {
      recorded("version=a100\n", "version=a200\nversion=c100\n");
      write(`${work}/status.out`, "a100 (head)\nc100 (head)\n");
      write(`${work}/status.2`, "a100 (head)\n");
      const result = rollback(PLANS["flask-migrate"]);
      expect(result.status, result.output).toBe(0);
      expect(result.output).toContain("OpsCrew migrated the database down with flask-migrate");
      expect(lines("tools.log")).toEqual([
        "flask db downgrade a100 FLASK_APP=shop:create_app() in .",
        "flask db current FLASK_APP=shop:create_app() in .",
        "flask db downgrade c100@-1 FLASK_APP=shop:create_app() in .",
        "flask db current FLASK_APP=shop:create_app() in .",
      ]);
    });

    it.each<[string, string, string, Record<string, string>, string[]]>([
      [
        "the first phase took a branch below its earlier head",
        "version=a100\nversion=b100\n",
        "version=a200\nversion=b200\n",
        { "status.out": "a100 (head)\nb050 (head)\n" },
        ["alembic downgrade a100 in .", "alembic downgrade b100 in .", "alembic current in ."],
      ],
      [
        "a step down a new branch took an earlier head below it",
        "version=audit1\nversion=visits2\n",
        "version=audit1\nversion=visits2\nversion=notes2\n",
        {
          "status.1": "audit1 (head)\nvisits2 (head)\nnotes1 (head)\n",
          "status.out": "audit1 (head)\nvisits1 (head)\n",
        },
        [
          "alembic downgrade notes2@-1 in .",
          "alembic current in .",
          "alembic downgrade notes1@-1 in .",
          "alembic current in .",
        ],
      ],
    ])("steps no further down once %s (073)", (_name, was, now, statuses, log) => {
      recorded(was, now);
      for (const [name, output] of Object.entries(statuses)) write(`${work}/${name}`, output);
      const result = rollback(PLANS.alembic);
      expect(result.status, result.output).toBe(1);
      expect(result.output).toMatch(
        /^::error::The down migrations with alembic finished, but the database isn't at the migrations of the version rolled back to \(its record in \.schema on the server\)/,
      );
      expect(result.output).toMatch(/the step failed\n$/);
      expect(lines("tools.log")).toEqual(log);
    });

    it("fails when a step down on a branch the running version added fails (073)", () => {
      recorded("version=a100\n", "version=a200\nversion=c100\n");
      write(`${work}/status.out`, "a100 (head)\nc100 (head)\n");
      const result = rollback(PLANS.alembic, { FAIL_ON: "@-1" });
      expect(result.status).toBe(1);
      expect(result.output).toMatch(
        /^::error::The down migrations with alembic failed\. Their output stays on the server in \S+\/app\/release\.log \(it can quote data from the database, so it is not printed here; opscrew\/RUNBOOK\.md has the SSH command\)\.\nthe step failed\n$/,
      );
      expect(lines("tools.log")).toEqual([
        "alembic downgrade a100 in .",
        "alembic current in .",
        "alembic downgrade c100@-1 in .",
      ]);
      // Both downs' output, in the log the error names.
      expect(read("release.log")?.split(`migrated ${SECRET_ROW}`)).toHaveLength(3);
      expect(read("release.log")).not.toContain("the release command's output");
    });

    it.each([
      [
        "a head left after the down to before any migration",
        "version=base\n",
        "version=7c9d1e2f3a4b\n",
        "1a2b3c4d5e6f\n",
        "1a2b3c4d5e6f",
      ],
      [
        "a new branch whose step down changes nothing",
        "version=a100\n",
        "version=a200\nversion=c100\n",
        "a100 (head)\nc100 (head)\n",
        "c100",
      ],
    ])("stops when a step down changes nothing: %s (073)", (_name, was, now, after, head) => {
      recorded(was, now);
      write(`${work}/status.out`, after);
      const result = rollback(PLANS.alembic);
      expect(result.status, result.output).toBe(1);
      expect(result.output).toMatch(
        /^::error::The down migrations with alembic took a migration off a branch the version running now added, but the status didn't change, so OpsCrew stopped\. Check app\.migrations\.down in opscrew\/plan\.yaml; its output stays on the server in /,
      );
      expect(result.output).toMatch(/the step failed\n$/);
      expect(lines("tools.log").slice(-2)).toEqual([
        `alembic downgrade ${head}@-1 in .`,
        "alembic current in .",
      ]);
    });

    it(`stops after ${ALEMBIC_STEPS} steps down on the branches the running version added (073)`, () => {
      recorded("version=a100\n", "version=a100\nversion=c9\n");
      for (let k = 1; k <= 4; k++) write(`${work}/status.${k}`, `a100 (head)\nc${9 - k} (head)\n`);
      // Two steps instead of ALEMBIC_STEPS, so the test runs quickly.
      const fragment = migrationDown(PLANS.alembic, migrationsOf(PLANS.alembic));
      const capped = fragment.map((line) => line.replace(`-ge ${ALEMBIC_STEPS} `, "-ge 2 "));
      expect(capped).not.toEqual(fragment);
      const result = rollback(PLANS.alembic, {}, capped);
      expect(result.status, result.output).toBe(1);
      expect(result.output).toMatch(
        new RegExp(
          `^::error::The down migrations with alembic took ${ALEMBIC_STEPS} steps down the branches the version running now added and still didn't reach the migrations of the version rolled back to, so OpsCrew stopped\\. Their output stays on the server in `,
        ),
      );
      expect(lines("tools.log")).toEqual([
        "alembic downgrade c9@-1 in .",
        "alembic current in .",
        "alembic downgrade c8@-1 in .",
        "alembic current in .",
        "alembic downgrade c7@-1 in .",
        "alembic current in .",
      ]);
    });

    it("records nothing without app.migrations", () => {
      expect(migrationRecord(testPlan())).toEqual([]);
    });
  });
});
