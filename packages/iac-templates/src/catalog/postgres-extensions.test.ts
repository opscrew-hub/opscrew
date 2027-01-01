import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  APP_SERVER,
  type DeployPlan,
  DeployPlanSchema,
  type PostgresExtension,
} from "@opscrew/plan-schema";
import { afterAll, describe, expect, it } from "vitest";
import { parse } from "yaml";
import { testPlan } from "../__fixtures__/plans";
import { renderDrill } from "../drill";
import { renderPortainerDrill } from "../drill/portainer";
import { IMAGES } from "../pins";
import { portainerTestPlan } from "../portainer-target/__fixtures__/plans";
import { portainerSnapshotParts } from "../portainer-target/snapshots";
import { renderPortainerStack } from "../portainer-target/stack";
import { renderCompose } from "../runtime";
import { shellQuote } from "../runtime/services";
import { fakeBin, shWorks } from "../workflow/__fixtures__/sh";
import { snapshotScript } from "../workflow/snapshot-script";
import {
  movedImageSnapshotStep,
  partRestore,
  snapshotFunctions,
  snapshotParts,
} from "../workflow/snapshots";
import { withLogins } from "./__fixtures__/plans";
import { initStepsFor, serviceImageKey, serviceImageRef } from "./index";
import {
  extensionsCheck,
  extensionsSetup,
  extensionsUpdate,
  extensionsUpdateCheck,
} from "./postgres-extensions";
import { loginsCheck, loginsSetup } from "./postgres-logins";

const APP_IMAGE = `ghcr.io/example/app@sha256:${"a".repeat(64)}`;

const root = mkdtempSync(join(tmpdir(), "opscrew-postgres-extensions-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

/**
 * The extensions a rendered restore in `text` checks are available before its drop, in its order
 * and joined by `, `, when it also installs each of them after that check; undefined otherwise.
 * Quotes and backslashes are dropped first, so any depth of `shellQuote` reads the same; the
 * human messages are never read.
 */
function restoresExtensions(text: string): string | undefined {
  const bare = text.replace(/['"\\]/g, "");
  const check = /pg_available_extensions WHERE name IN \(([^)]*)\)/.exec(bare);
  if (check === null) return undefined;
  const checked = check[1]?.split(",").map((name) => name.trim()) ?? [];
  const after = bare.slice(check.index + check[0].length);
  const installed = [...after.matchAll(/CREATE EXTENSION IF NOT EXISTS (\S+) CASCADE;/g)].map(
    (match) => match[1],
  );
  if (checked.some((name) => !installed.includes(name))) return undefined;
  return checked.join(", ");
}

/**
 * A fake tool that appends its name and arguments (one per `[…]`) to `$WORK/calls`, reads its
 * stdin, prints `$<NAME>_PRINTS` and exits with `$<NAME>_EXIT` (`PSQL_…`, `PG_RESTORE_…`).
 */
function recorder(name: string): string {
  const prefix = name.toUpperCase();
  return [
    "#!/bin/sh",
    `printf '${name}' >> "$WORK/calls"`,
    'for a in "$@"; do printf \' [%s]\' "$a" >> "$WORK/calls"; done',
    'echo >> "$WORK/calls"',
    "cat > /dev/null",
    `[ -z "\${${prefix}_PRINTS:-}" ] || echo "$${prefix}_PRINTS"`,
    `exit "\${${prefix}_EXIT:-0}"`,
  ].join("\n");
}

/** `script` run by sh from a file, with fake `psql` and `pg_restore` first on PATH. */
function runWithFakes(script: string, env: Record<string, string>) {
  const work = mkdtempSync(join(root, "run-")).replaceAll("\\", "/");
  fakeBin(work, { psql: recorder("psql"), pg_restore: recorder("pg_restore") });
  const file = `${work}/script.sh`;
  writeFileSync(file, `PATH="$(cd "$WORK/bin" && pwd):$PATH"; export PATH; ${script}`);
  const result = spawnSync("sh", [file], {
    input: "",
    env: { ...process.env, WORK: work, ...env },
    encoding: "utf8",
  });
  const calls = existsSync(`${work}/calls`) ? readFileSync(`${work}/calls`, "utf8") : "";
  return {
    status: result.status,
    output: `${result.stdout}${result.stderr}`,
    calls: calls.split("\n").filter(Boolean),
  };
}

function withExtensions(plan: DeployPlan, extensions: readonly PostgresExtension[]): DeployPlan {
  return DeployPlanSchema.parse({
    ...plan,
    services: plan.services.map((service) =>
      service.kind === "postgres"
        ? { ...service, options: { ...service.options, extensions: [...extensions] } }
        : service,
    ),
  });
}

function dbOf(plan: DeployPlan) {
  const db = plan.services.find((service) => service.kind === "postgres");
  if (db === undefined) throw new Error("expected a postgres service in test plan");
  return db;
}

describe("PostgreSQL extensions (045)", () => {
  it("picks pgvector for vector, postgis for PostGIS, and keeps postgres for contrib-only or unset", () => {
    const plain = testPlan();
    const contrib = withExtensions(plain, ["pgcrypto", "pg_trgm"]);
    const vec = withExtensions(plain, ["vector", "pg_trgm"]);
    const geo = withExtensions(plain, ["postgis", "postgis_topology", "postgis_raster"]);

    expect(serviceImageKey(dbOf(plain))).toBe("postgres");
    expect(serviceImageRef(dbOf(plain))).toBe(IMAGES.postgres.ref);

    expect(serviceImageKey(dbOf(contrib))).toBe("postgres");
    expect(serviceImageRef(dbOf(contrib))).toBe(IMAGES.postgres.ref);

    expect(serviceImageKey(dbOf(vec))).toBe("pgvector");
    expect(serviceImageRef(dbOf(vec))).toBe(IMAGES.pgvector.ref);

    expect(serviceImageKey(dbOf(geo))).toBe("postgis");
    expect(serviceImageRef(dbOf(geo))).toBe(IMAGES.postgis.ref);
  });

  it("renders Compose, snapshot parts, and server restore drills with the resolved extension image", () => {
    for (const [extensions, expectedRef] of [
      [["vector"], IMAGES.pgvector.ref],
      [["postgis", "postgis_raster"], IMAGES.postgis.ref],
      [["pgcrypto"], IMAGES.postgres.ref],
    ] as const) {
      const plan = withExtensions(withLogins(testPlan()), extensions);
      const compose = parse(renderCompose(plan).content) as {
        services: Record<string, { image: string }>;
      };
      expect(compose.services.db?.image).toBe(expectedRef);

      const parts = snapshotParts(plan);
      expect(parts.find((part) => part.name === "db")?.image).toBe(expectedRef);

      const drillFiles = renderDrill(
        plan,
        { id: "20261126000000", parts: ["db"] },
        { image: APP_IMAGE, env: { app: "PORT=3000\n", services: { db: "POSTGRES_USER=app\n" } } },
      );
      const drillCompose = parse(
        drillFiles.find((file) => file.path.endsWith("/compose.yaml"))?.content ?? "",
      ) as { services: Record<string, { image: string }> };
      expect(drillCompose.services.db?.image).toBe(expectedRef);
      // The drill's Compose files hold no restore: the server's snapshot script (its functions
      // and drill command) checks exactly this plan's extensions and installs them (T4508).
      expect(restoresExtensions(snapshotScript(plan).join("\n"))).toEqual(extensions.join(", "));
    }
  });

  it("renders Portainer stack, db-init, snapshot parts, and Portainer drills with the resolved extension image", () => {
    const ctx = {
      opscrewVersion: "0.2.12",
      github: { owner: "example", repo: "app" },
      deploySshPublicKey: "ssh-ed25519 AAAA",
    };
    for (const [extensions, expectedRef] of [
      [["vector"], IMAGES.pgvector.ref],
      [["postgis"], IMAGES.postgis.ref],
    ] as const) {
      const plan = withExtensions(withLogins(portainerTestPlan({ postgres: true })), extensions);
      const stack = parse(renderPortainerStack(plan, ctx).content) as {
        services: Record<string, { image: string; entrypoint?: string[] }>;
      };
      expect(stack.services.db?.image).toBe(expectedRef);
      expect(stack.services["db-init"]?.image).toBe(expectedRef);
      const initScript = stack.services["db-init"]?.entrypoint?.[2] ?? "";
      expect(initScript).toContain("CREATE EXTENSION IF NOT EXISTS");
      expect(initScript).not.toContain("REFRESH COLLATION VERSION");

      const parts = portainerSnapshotParts(plan);
      expect(parts.find((part) => part.name === "db")?.image).toBe(expectedRef);

      const drill = renderPortainerDrill(
        plan,
        { id: "20261126000000", parts: ["db"] },
        { image: APP_IMAGE },
      );
      const drillDoc = parse(drill.services) as { services: Record<string, { image: string }> };
      expect(drillDoc.services.db?.image).toBe(expectedRef);
      expect(drillDoc.services["db-init"]?.image).toBe(expectedRef);
      // Its services hold no restore: the manual and scheduled drills load the db part through
      // partRestore, which checks exactly this plan's extensions and installs them (T4508).
      const db = parts.find((part) => part.name === "db");
      const load = db === undefined ? undefined : partRestore(db).load?.("/snapshot/db.dump");
      expect(restoresExtensions(load ?? "")).toEqual(extensions.join(", "));
    }
  });

  it("builds superuser setup steps for extensions alone and before logins when separate logins are on", () => {
    const extOnly = withExtensions(testPlan(), ["vector", "uuid-ossp"]);
    expect(initStepsFor(extOnly)).toEqual([
      {
        service: "db",
        check: ["sh", "-c", extensionsCheck(["vector", "uuid-ossp"])],
        run: [
          "sh",
          "-c",
          extensionsSetup("db", ["vector", "uuid-ossp"], { guardEventTriggers: false }),
        ],
      },
      {
        service: "db",
        check: ["sh", "-c", extensionsUpdateCheck(["vector"])],
        run: ["sh", "-c", extensionsUpdate("db", ["vector"], { guardEventTriggers: false })],
      },
    ]);

    const both = withExtensions(withLogins(testPlan()), ["vector"]);
    expect(initStepsFor(both)).toEqual([
      {
        service: "db",
        check: ["sh", "-c", extensionsCheck(["vector"])],
        run: ["sh", "-c", extensionsSetup("db", ["vector"], { guardEventTriggers: true })],
      },
      {
        service: "db",
        check: ["sh", "-c", extensionsUpdateCheck(["vector"])],
        run: ["sh", "-c", extensionsUpdate("db", ["vector"], { guardEventTriggers: true })],
      },
      {
        service: "db",
        check: ["sh", "-c", loginsCheck()],
        run: ["sh", "-c", loginsSetup("db")],
      },
    ]);

    // Check script verifies pg_extension count only
    const check = extensionsCheck(["vector", "uuid-ossp"]);
    expect(check).toContain("pg_extension");
    expect(check).toContain("vector");
    expect(check).toContain("uuid-ossp");
    expect(check).not.toContain("pg_database_collation_actual_version");

    // Update check and update script use ALTER EXTENSION ... UPDATE guarded by default_version
    const updCheck = extensionsUpdateCheck(["vector"]);
    expect(updCheck).toContain("pg_available_extensions");
    expect(updCheck).toContain("IS DISTINCT FROM a.default_version");
    const upd = extensionsUpdate("db", ["vector"], { guardEventTriggers: true });
    expect(upd).toContain("pg_event_trigger");
    expect(upd).toContain('ALTER EXTENSION "vector" UPDATE;');

    // Setup script guards event triggers when requested and creates extensions cleanly
    const setup = extensionsSetup("db", ["vector", "uuid-ossp"], { guardEventTriggers: true });
    expect(setup).toContain("pg_event_trigger");
    expect(setup).not.toContain("REINDEX DATABASE");
    expect(setup).not.toContain("REFRESH COLLATION VERSION");
    expect(setup).toContain('CREATE EXTENSION IF NOT EXISTS "vector" CASCADE;');
    expect(setup).toContain('CREATE EXTENSION IF NOT EXISTS "uuid-ossp" CASCADE;');
  });

  it("installs and updates nothing beside names of PostgreSQL's own in public, with separate logins", () => {
    for (const [script, change] of [
      [
        (guardEventTriggers: boolean) => extensionsSetup("db", ["citext"], { guardEventTriggers }),
        'CREATE EXTENSION IF NOT EXISTS "citext" CASCADE;',
      ],
      [
        (guardEventTriggers: boolean) => extensionsUpdate("db", ["vector"], { guardEventTriggers }),
        'ALTER EXTENSION "vector" UPDATE;',
      ],
    ] as const) {
      // The shell's quoting of the SQL's own quotes is no part of it.
      const guarded = script(true).replaceAll("'\\''", "'");
      // Nobody makes such a name, or another schema `public`, from the lock to the end, and the look
      // comes after whoever may have done so before it.
      const order = [
        "BEGIN ISOLATION LEVEL READ COMMITTED;",
        "LOCK TABLE pg_catalog.pg_namespace, pg_catalog.pg_proc, pg_catalog.pg_operator IN SHARE ROW EXCLUSIVE MODE;",
        "PERFORM pg_catalog.pg_stat_clear_snapshot();",
        "a.backend_xid IS NOT NULL",
        // Every login's but a superuser's, whatever its rights.
        "AND u.rolsuper IS NOT TRUE",
        "FROM pg_catalog.pg_prepared_xacts p WHERE p.database = pg_catalog.current_database()",
        // After the first look, only what that one found.
        "WHERE round = 0 OR o.xid = ANY (held);",
        "EXIT WHEN waiting IS NULL OR round = 60;",
        "PERFORM pg_catalog.pg_sleep(0.5);",
        "IF waiting IS NOT NULL THEN RAISE EXCEPTION 'PostgreSQL db still has a transaction open after 30 seconds ",
        "Open: %', waiting; END IF;",
        "FROM pg_catalog.pg_proc o WHERE o.pronamespace = 'public'::pg_catalog.regnamespace",
        "FROM pg_catalog.pg_operator o WHERE o.oprnamespace = 'public'::pg_catalog.regnamespace",
        "IF names IS NOT NULL THEN RAISE EXCEPTION 'PostgreSQL db has functions or operators in the schema public that are named like PostgreSQL''s own. ",
        // The names end the message, however many there are.
        "Then try again. Their names: %', names; END IF;",
        change,
        "COMMIT;",
      ].map((part) => guarded.indexOf(part));
      expect(order).not.toContain(-1);
      expect(order).toEqual([...order].sort((a, b) => a - b));
      // What to do has to work while the plan asks for the extension.
      expect(guarded).toContain(
        "as app_owner, by hand on the server or with a migration you deploy",
      );
      expect(script(false)).not.toMatch(/LOCK TABLE|named like|pg_sleep/);
      if (!shWorks()) continue;
      const check = spawnSync("sh", ["-n"], { input: `${script(true)}\n`, encoding: "utf8" });
      expect(check.status, check.stderr).toBe(0);
    }
  });

  it("never moves a pgvector database without a snapshot (#336)", () => {
    const other = movedImageSnapshotStep(testPlan(), "/srv/apps/shop");
    expect(other.join("\n")).not.toContain("pgvector");
    const vecPlan = withExtensions(testPlan(), ["vector"]);
    const lines = movedImageSnapshotStep(vecPlan, "/srv/apps/shop");
    const script = lines.join("\n");
    expect(script).toContain("docker inspect -f '{{.Config.Image}}'");
    if (!shWorks()) return;

    const check = spawnSync("sh", ["-n"], { input: `${script}\n`, encoding: "utf8" });
    expect(check.status, check.stderr).toBe(0);

    const runBranch = (env: { cur: string; next: string; snapRc: number; version?: string }) => {
      const dir = mkdtempSync(join(tmpdir(), "opscrew-pgv-snap-"));
      try {
        fakeBin(dir, {
          docker: [
            "#!/bin/sh",
            'case "$1 $2" in',
            '  "compose ps") echo "cid123" ;;',
            '  "inspect -f") case "$3" in',
            '    *State.Status*) [ -z "$FAKE_CUR" ] || printf "running healthy" ;;',
            '    *) printf "%s" "$FAKE_CUR" ;;',
            "    esac ;;",
            '  "compose config") printf "%s" "$FAKE_NEXT" ;;',
            "esac",
          ].join("\n"),
        });
        writeFileSync(
          join(dir, "snapshot.sh"),
          `snapshot_version() { echo "\${FAKE_VERSION-v1}"; }\nsnapshot_cmd_take() { echo "CALLED:$1" >> "${join(dir, "calls").replaceAll("\\", "/")}"; return ${env.snapRc}; }\n`,
          "utf8",
        );
        const res = spawnSync("sh", ["-eu"], {
          cwd: dir,
          env: {
            ...process.env,
            MODE: "deploy",
            FAKE_CUR: env.cur,
            FAKE_NEXT: env.next,
            FAKE_VERSION: env.version ?? "v1",
            RUN_IMAGE: `ghcr.io/acme/shop@sha256:${"a".repeat(64)}`,
          },
          input: `PATH="$(cd bin && pwd):$PATH"; export PATH\n${script}\necho "TAKEN=\${_snapshot_done:-0}"\n`,
          encoding: "utf8",
        });
        const calls = existsSync(join(dir, "calls"))
          ? readFileSync(join(dir, "calls"), "utf8").trim()
          : "";
        return { status: res.status, stdout: res.stdout, stderr: res.stderr, calls };
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    };

    // 1. Same image -> skips snapshot
    const same = runBranch({ cur: IMAGES.pgvector.ref, next: IMAGES.pgvector.ref, snapRc: 0 });
    expect(same.status, same.stderr).toBe(0);
    expect(same.calls).toBe("");
    expect(same.stdout).toContain("TAKEN=0");

    // 2. Different image -> takes release snapshot and marks _snapshot_done=1
    const diff = runBranch({
      cur: "pgvector/pgvector:0.8.7-pg17-trixie@sha256:old",
      next: IMAGES.pgvector.ref,
      snapRc: 0,
    });
    expect(diff.status, diff.stderr).toBe(0);
    expect(diff.calls).toBe("CALLED:release");
    expect(diff.stdout).toContain("TAKEN=1");

    // 3. Empty config --images output -> fails closed by taking snapshot
    const empty = runBranch({ cur: IMAGES.pgvector.ref, next: "", snapRc: 0 });
    expect(empty.status, empty.stderr).toBe(0);
    expect(empty.calls).toBe("CALLED:release");
    expect(empty.stdout).toContain("TAKEN=1");

    // 3b. Empty running image (a failed inspect) -> also fails closed by taking snapshot
    const unread = runBranch({ cur: "", next: IMAGES.pgvector.ref, snapRc: 0 });
    expect(unread.status, unread.stderr).toBe(0);
    expect(unread.calls).toBe("CALLED:release");
    expect(unread.stdout).toContain("TAKEN=1");

    // 4. Snapshot failure -> exits 1 before recreating the database container
    const failed = runBranch({
      cur: "pgvector/pgvector:0.8.7-pg17-trixie@sha256:old",
      next: IMAGES.pgvector.ref,
      snapRc: 1,
    });
    expect(failed.status).toBe(1);
    expect(failed.calls).toBe("CALLED:release");
    expect(failed.stderr).toContain("could not take a snapshot before upgrading pgvector");

    // 5. No version of the app was released there yet -> nothing to take one of
    const none = runBranch({
      cur: "pgvector/pgvector:0.8.7-pg17-trixie@sha256:old",
      next: IMAGES.pgvector.ref,
      snapRc: 1,
      version: "",
    });
    expect(none.status, none.stderr).toBe(0);
    expect(none.calls).toBe("");
  });

  it("keeps the configured extensions in every restore of a snapshot, drills and Portainer's included (T4508)", () => {
    for (const logins of [true, false]) {
      const base = logins ? withLogins(testPlan()) : testPlan();
      const plan = withExtensions(base, ["vector", "pg_trgm"]);
      const part = snapshotParts(plan).find((each) => each.name === "db");
      expect(part?.extensions).toEqual(["vector", "pg_trgm"]);
      const load = part === undefined ? undefined : partRestore(part).load?.("/snapshot/db.dump");
      expect(load).toBeDefined();
      // Checked on the target before the database is dropped, installed after it is made anew.
      const available = load?.indexOf("pg_available_extensions") ?? -1;
      const dropped = load?.indexOf("DROP DATABASE IF EXISTS app") ?? -1;
      const installed = load?.indexOf('CREATE EXTENSION IF NOT EXISTS "vector" CASCADE;') ?? -1;
      expect(available).toBeGreaterThan(-1);
      expect(dropped).toBeGreaterThan(available);
      expect(installed).toBeGreaterThan(dropped);
    }

    // The Portainer drill restores through the same part.
    const portainer = withExtensions(withLogins(portainerTestPlan({ postgres: true })), ["vector"]);
    expect(portainerSnapshotParts(portainer).find((p) => p.name === "db")?.extensions).toEqual([
      "vector",
    ]);

    // Without extensions the part and its restore are as before.
    const plain = snapshotParts(withLogins(testPlan())).find((each) => each.name === "db");
    expect(plain).not.toHaveProperty("extensions");
    expect(plain === undefined ? "" : partRestore(plain).load?.("/f")).not.toContain(
      "pg_available_extensions",
    );
  });

  it("produces byte-for-byte identical Compose output when extensions is unset", () => {
    const base = testPlan();
    const withEmpty = withExtensions(base, []);
    expect(renderCompose(withEmpty).content).toBe(renderCompose(base).content);
    expect(initStepsFor(withEmpty)).toEqual([]);
  });
});

describe.skipIf(!shWorks())("a single login's in-place restore with extensions (T4508)", () => {
  const plan = withExtensions(testPlan(), ["vector", "pg_trgm"]);
  const part = snapshotParts(plan).find((each) => each.name === "db");
  const load = part === undefined ? "" : (partRestore(part).load?.("/snapshot/db.dump") ?? "");

  it("is the load the server's part_restore runs", () => {
    expect(load).not.toBe("");
    expect(snapshotFunctions(plan, APP_SERVER, '"$APPS_DIR"/app').join("\n")).toContain(
      shellQuote(load),
    );
  });

  it("drops nothing and restores nothing when the image lacks an extension", () => {
    const ran = runWithFakes(load, { PSQL_PRINTS: "1" });
    expect(ran.status).not.toBe(0);
    expect(ran.calls).toHaveLength(1);
    expect(ran.calls[0]).toContain("[-d] [postgres]");
    expect(ran.output).toContain("PostgreSQL db's image lacks the extensions vector, pg_trgm");
  });

  it("drops nothing when the availability read itself fails, and says so", () => {
    const ran = runWithFakes(load, { PSQL_EXIT: "2" });
    expect(ran.status).not.toBe(0);
    expect(ran.calls).toHaveLength(1);
    expect(ran.output).toContain(
      "OpsCrew could not read PostgreSQL db's available extensions (its connection or login failed)",
    );
    expect(ran.output).not.toContain("lacks the extensions");
  });

  it("with every extension offered, makes the database anew, restores the full dump, then installs", () => {
    const ran = runWithFakes(load, { PSQL_PRINTS: "2" });
    expect(ran.status, ran.output).toBe(0);
    expect(ran.calls).toHaveLength(4);
    const [available, recreate, restore, install] = ran.calls;
    expect(available).toContain("[-d] [postgres]");
    expect(recreate).toContain("[DROP DATABASE IF EXISTS app WITH (FORCE)]");
    expect(restore).toMatch(/^pg_restore .*\[--single-transaction\] \[\/snapshot\/db\.dump\]$/);
    expect(install).toMatch(/^psql .*\[-d\] \[app\]$/);
  });
});
