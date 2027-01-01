import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import type { RemoteExec } from "@opscrew/contracts";
import { sha256Hex } from "@opscrew/core";
import { fakeSecret } from "@opscrew/core/testing";
import {
  appDir,
  EARLIER_POSTGRES_PINS,
  IMAGES,
  loginsSetup,
  migratedPostgresMounts,
  OWNER_PASSWORD_ENV,
  RUNTIME_PASSWORD_ENV,
} from "@opscrew/iac-templates";
import { DeployPlanSchema } from "@opscrew/plan-schema";
import { expect, it } from "vitest";
import { stringify } from "yaml";
import { coldPostgresPlan, coldPostgresScript } from "../snapshot/cold-postgres";
import type { ScriptHost } from "../snapshot/hosts";
import { testPlan } from "../testing";
import { rebuildPlan } from "./postgres-rebuild";
import { cutoverScript } from "./postgres-rebuild-cutover";
import { databaseFingerprint } from "./postgres-rebuild-data";
import { lookForRebuild } from "./postgres-rebuild-host";
import { postgresSnapshotScripts } from "./postgres-rebuild-release";
import { prepareRebuild } from "./postgres-rebuild-remote";
import type { PendingPostgresRelease } from "./postgres-rebuild-stage";
import { postgresWindow } from "./postgres-rebuild-window";

const DRIVER =
  "docker:29-cli@sha256:4e60c31615e83523afbb59773b25d055c0da9edcd5f80a4c6a6eebad49de1a25";
const enabled =
  process.env.OPSCREW_DOCKER_TESTS === "1" &&
  spawnSync("docker", ["version"], { stdio: "ignore" }).status === 0;

it.skipIf(!enabled)(
  "recovers before exposing the database, and only rolls forward after the new generation takes a write",
  async () => {
    const app = "win" + randomBytes(3).toString("hex"),
      volume = app + "-files";
    const docker = (args: string[], input = "") => {
      const v = spawnSync("docker", args, { input, encoding: "utf8", timeout: 180000 });
      if (v.status !== 0) throw new Error(`Fixture docker ${args[0]} failed: ${v.stderr}`);
      return v.stdout.trim();
    };
    docker(["volume", "create", volume]);
    const root = docker(["volume", "inspect", "-f", "{{.Mountpoint}}", volume]);
    const base = testPlan({ deployed: true });
    const plan = DeployPlanSchema.parse({
      ...base,
      app: { ...base.app, name: app },
      services: base.services.map((s) =>
        s.kind === "postgres"
          ? { ...s, version: "17", options: { extensions: ["vector"], logins: "separate" } }
          : s,
      ),
    });
    const service = plan.services.find((s) => s.kind === "postgres")!;
    const map = (s: string) =>
      s.replaceAll(appDir(plan), root).replaceAll(`/srv/data/${app}`, root);
    const remote: RemoteExec = {
      host: "localhost",
      async run(command, options) {
        const proc = spawnSync(
          "docker",
          [
            "run",
            "--rm",
            "--init",
            "-i",
            "--network",
            "none",
            "--read-only",
            "--mount",
            "type=bind,source=/var/run/docker.sock,target=/var/run/docker.sock,readonly",
            "--mount",
            `type=volume,source=${volume},target=${root}`,
            "--entrypoint",
            "sh",
            DRIVER,
            "-s",
          ],
          {
            input: map(options?.input ?? command) + "\n",
            encoding: "utf8",
            timeout: options?.timeoutMs ?? 180000,
          },
        );
        return { exitCode: proc.status ?? 1, stdout: proc.stdout ?? "", stderr: proc.stderr ?? "" };
      },
    };
    const shell = async (script: string) => {
      const v = await remote.run("sh -s", { input: script, timeoutMs: 300000 });
      if (v.exitCode !== 0) throw new Error(`Fixture shell failed: ${v.stderr.slice(-1600)}`);
      return v.stdout.trim();
    };
    const save = (file: string, text: string) =>
      docker(
        [
          "run",
          "--rm",
          "-i",
          "--network",
          "none",
          "-v",
          `${volume}:/fixture`,
          IMAGES.busybox.ref,
          "sh",
          "-c",
          'umask 077; cat > "/fixture/$1"',
          "sh",
          file,
        ],
        text,
      );
    const dbName = app + "-db",
      appName = app + "-writer";
    const sourceSchema = {
      name: app,
      services: {
        db: {
          container_name: dbName,
          // A database an earlier release set up: the plan, the cutover and the recovery take it.
          image: EARLIER_POSTGRES_PINS[0],
          restart: "unless-stopped",
          env_file: ["db.env"],
          volumes: [`${root}/db:/var/lib/postgresql/data`],
        },
        app: {
          container_name: appName,
          image: IMAGES.busybox.ref,
          restart: "unless-stopped",
          command: ["sleep", "3600"],
        },
      },
    };
    const sourceText = stringify(sourceSchema);
    const sql = (query: string) =>
      docker(
        ["exec", "-i", dbName, "psql", "-XqAt", "-v", "ON_ERROR_STOP=1", "-U", "app", "-d", "app"],
        query,
      );
    const trySql = (query: string) =>
      spawnSync(
        "docker",
        ["exec", "-i", dbName, "psql", "-XqAt", "-v", "ON_ERROR_STOP=1", "-U", "app", "-d", "app"],
        { input: query, encoding: "utf8", timeout: 180000 },
      );
    const attempts: string[] = [];
    let rehearsal = "";
    try {
      save(
        "db.env",
        [
          "POSTGRES_USER=app",
          "POSTGRES_DB=app",
          ...["POSTGRES_PASSWORD", OWNER_PASSWORD_ENV, RUNTIME_PASSWORD_ENV].map(
            (k) => `${k}=${fakeSecret("generic-password", app + k)}`,
          ),
        ].join("\n") + "\n",
      );
      save("compose.yaml", sourceText);
      await shell(
        `cd ${root}; mkdir -m 700 db; docker compose up -d >/dev/null; n=0; until docker exec ${dbName} pg_isready -q -h 127.0.0.1 -d app -U app; do n=$((n+1)); test "$n" -lt 120 || exit 1; sleep 1; done`,
      );
      sql(
        "CREATE TABLE notes(id serial PRIMARY KEY, body text); INSERT INTO notes(body) VALUES ('initial');",
      );
      docker(["exec", dbName, "sh", "-ec", loginsSetup("db")]);
      sql(
        [
          "SET ROLE app_owner;",
          "ALTER TABLE notes ENABLE ROW LEVEL SECURITY;",
          "ALTER TABLE notes FORCE ROW LEVEL SECURITY;",
          "CREATE POLICY tenant_notes ON notes FOR SELECT TO app_runtime USING (body='initial');",
          "CREATE FUNCTION authorized_note(text) RETURNS boolean LANGUAGE sql STABLE AS 'SELECT $1=''initial''';",
          "REVOKE ALL ON FUNCTION authorized_note(text) FROM PUBLIC;",
          "GRANT EXECUTE ON FUNCTION authorized_note(text) TO app_runtime;",
          "CREATE TABLE labels(id serial PRIMARY KEY, note_id int NOT NULL REFERENCES notes(id), tag text NOT NULL UNIQUE, CONSTRAINT tag_not_blank CHECK (length(btrim(tag)) > 0));",
          "CREATE INDEX labels_tag_idx ON labels(tag);",
          "GRANT CREATE ON SCHEMA public TO app_runtime;",
        ].join(" "),
      );
      sql(
        "SET ROLE app_runtime; INSERT INTO labels(note_id, tag) VALUES (1, 'čaša'), (1, '東京'), (1, 'über');",
      );
      // A table and a function the app made itself, as its runtime login.
      sql(
        "SET ROLE app_runtime; CREATE TABLE own_jobs(id serial PRIMARY KEY, v text); INSERT INTO own_jobs(v) VALUES ('a'); CREATE FUNCTION own_role() RETURNS text LANGUAGE sql SECURITY DEFINER AS 'SELECT current_user::text';",
      );
      const look = await lookForRebuild(
        remote,
        {
          app,
          service: "db",
          dataDir: root + "/db",
          candidate: root + "/db.pgvector-17",
          dump: root + "/.opscrew-rebuild-db.dump",
        },
        (v) => v,
      );
      if (!look.facts) throw new Error("Missing source.");
      const input = {
        plan,
        change: { service, recorded: [], planned: ["vector"] },
        environment: "test",
        facts: look.facts,
      };
      const snapshots = postgresSnapshotScripts(plan, service.name, []);
      save("snapshot.sh", snapshots.source);
      rehearsal = rebuildPlan(input).hash;
      const checksum = await prepareRebuild(remote, input, rehearsal);
      sql("INSERT INTO notes(body) VALUES ('after-online-rehearsal');");
      const targetText = map(
        stringify({
          ...sourceSchema,
          services: {
            ...sourceSchema.services,
            db: {
              ...sourceSchema.services.db,
              image: IMAGES.pgvector.ref,
              volumes: migratedPostgresMounts(app, "db", rehearsal),
            },
          },
        }),
      );
      const commit = "a".repeat(40);
      const pending: PendingPostgresRelease = {
        app,
        environment: "test",
        service: "db",
        branch: "main",
        stage: sha256Hex(app),
        rehearsal,
        archive: checksum,
        sourceCompose: sha256Hex(sourceText),
        targetCompose: sha256Hex(targetText),
        targetPlan: sha256Hex("plan"),
        workflow: sha256Hex("workflow"),
        sourceWorkflow: sha256Hex("source workflow"),
        workflowChanges: [],
        snapshot: { source: sha256Hex(snapshots.source), target: sha256Hex(snapshots.target) },
        base: commit,
        source: look.facts,
      };
      const first = await postgresWindow(remote, input, pending, {
        commit,
        image: IMAGES.pgvector.ref,
      });
      const record = sha256Hex("fixture-checkpoint");
      save(".opscrew-postgres-release.json", "fixture-checkpoint");
      attempts.push(first.hash);
      const interruption = cutoverScript(input, pending, first, targetText, { record }).replace(
        "\nadvance forward\n",
        () => "\nkill -KILL $$\nadvance forward\n",
      );
      const interrupted = await remote.run("sh -s", { input: interruption, timeoutMs: 300000 });
      expect(interrupted.exitCode, interrupted.stderr).toBe(137);
      expect(await shell(cutoverScript(input, pending, first, targetText, { record }))).toBe(
        `window ${first.hash} recovered`,
      );
      expect(await shell(`cd ${root}; sha256sum snapshot.sh | cut -d ' ' -f 1`)).toBe(
        sha256Hex(snapshots.source),
      );
      expect(sql("SELECT body FROM notes ORDER BY id")).toBe("initial\nafter-online-rehearsal");
      expect(
        docker(["inspect", "-f", "{{.State.Running}} {{.HostConfig.RestartPolicy.Name}}", appName]),
      ).toBe("true unless-stopped");
      const failedStart = await postgresWindow(
        remote,
        input,
        pending,
        { commit, image: IMAGES.pgvector.ref },
        first.hash,
      );
      attempts.push(failedStart.hash);
      const refuseStart = cutoverScript(input, pending, failedStart, targetText, {
        record,
      }).replace(
        'docker start "$next" >/dev/null 2>&1 || { recover_unstarted;',
        "false || { recover_unstarted;",
      );
      expect(await shell(refuseStart)).toBe(`window ${failedStart.hash} recovered`);
      expect(sql("SET ROLE app_runtime; SELECT body FROM notes ORDER BY id")).toBe("initial");
      const changedPolicy = await postgresWindow(
        remote,
        input,
        pending,
        { commit, image: IMAGES.pgvector.ref },
        failedStart.hash,
      );
      attempts.push(changedPolicy.hash);
      const tamper = cutoverScript(input, pending, changedPolicy, targetText, { record }).replace(
        'target_digest="$(',
        'docker exec "$final" psql -Xq -U app -d app -c "ALTER TABLE notes NO FORCE ROW LEVEL SECURITY"\ntarget_digest="$(',
      );
      const rejected = await remote.run("sh -s", { input: tamper, timeoutMs: 300000 });
      expect(rejected.exitCode).not.toBe(0);
      expect(rejected.stderr).toContain("differ from the frozen source");
      expect(
        await shell(cutoverScript(input, pending, changedPolicy, targetText, { record })),
      ).toBe(`window ${changedPolicy.hash} recovered`);
      const second = await postgresWindow(
        remote,
        input,
        pending,
        { commit, image: IMAGES.pgvector.ref },
        changedPolicy.hash,
      );
      attempts.push(second.hash);
      const normal = cutoverScript(input, pending, second, targetText, { record });
      const afterWrite = normal.replace(
        'wait_db "$current" || return 1',
        `wait_db "$current" || return 1; docker exec "$current" psql -Xq -U app -d app -c "INSERT INTO notes(body) VALUES ('first-target-write')"; exit 47`,
      );
      expect((await remote.run("sh -s", { input: afterWrite, timeoutMs: 300000 })).exitCode).toBe(
        47,
      );
      expect(await shell(normal)).toBe(`window ${second.hash} live`);
      expect(sql("SELECT body FROM notes ORDER BY id")).toBe(
        "initial\nafter-online-rehearsal\nfirst-target-write",
      );
      expect(await shell(`cd ${root}; sha256sum snapshot.sh | cut -d ' ' -f 1`)).toBe(
        sha256Hex(snapshots.target),
      );
      expect(sql("SELECT extname FROM pg_extension WHERE extname='vector'")).toBe("vector");
      expect(sql("SET ROLE app_runtime; SELECT body FROM notes ORDER BY id")).toBe("initial");
      expect(
        sql(
          "SELECT relrowsecurity AND relforcerowsecurity FROM pg_class WHERE oid='notes'::regclass",
        ),
      ).toBe("t");
      // Indexed non-ASCII text, UNIQUE/CHECK/FK constraints, and sequence continuity on glibc.
      expect(
        sql(
          "SET ROLE app_runtime; SET enable_seqscan = off; SELECT tag FROM labels WHERE tag='東京'",
        ),
      ).toBe("東京");
      expect(
        sql(
          "SET ROLE app_runtime; SET enable_seqscan = off; SELECT tag FROM labels WHERE tag='čaša'",
        ),
      ).toBe("čaša");
      expect(
        sql(
          "SET ROLE app_runtime; INSERT INTO labels(note_id, tag) VALUES (1, 'naïve') RETURNING id",
        ),
      ).toBe("4");
      expect(
        sql(
          "SET ROLE app_runtime; ALTER TABLE own_jobs ADD COLUMN n int; INSERT INTO own_jobs(v) VALUES ('b') RETURNING id; SELECT own_role();",
        ),
      ).toBe("2\napp_runtime");
      for (const refused of [
        "SET ROLE app_runtime; INSERT INTO labels(note_id, tag) VALUES (1, 'čaša');",
        "SET ROLE app_runtime; INSERT INTO labels(note_id, tag) VALUES (1, '   ');",
        "SET ROLE app_runtime; INSERT INTO labels(note_id, tag) VALUES (999, 'orphan');",
      ]) {
        expect(trySql(refused).status, refused).not.toBe(0);
      }
      expect(
        sql(
          [
            "SET search_path = pg_catalog;",
            "CREATE SCHEMA opscrew_amcheck;",
            "CREATE EXTENSION amcheck SCHEMA opscrew_amcheck;",
            "SELECT opscrew_amcheck.bt_index_check('public.labels_tag_idx'::regclass, true);",
            "SELECT opscrew_amcheck.bt_index_check('public.labels_tag_key'::regclass, true);",
            "DROP SCHEMA opscrew_amcheck CASCADE;",
            "SELECT 'ok';",
          ].join("\n"),
        ),
      ).toContain("ok");
      expect(await shell(normal)).toBe(`window ${second.hash} live`);
      expect(
        docker(["inspect", "-f", "{{.State.Running}} {{.HostConfig.RestartPolicy.Name}}", appName]),
      ).toBe("true unless-stopped");
      await shell(`test -f ${root}/db && test -s ${root}/db.original-${second.hash}/PG_VERSION`);
      // A replacement machine has a copied snapshot and its recovered runtime credentials, but
      // neither the old PGDATA nor the migrated directory. Prove ordinary Compose refuses to
      // start empty and the authorized logical restore installs the same intended generation.
      const replacement = root + "/replacement";
      const archiveId = "snapshot17";
      await shell(
        `mkdir -p -m 700 ${replacement}/.snapshots/${archiveId}; cp ${root}/db.env ${replacement}/db.env; docker exec ${dbName} pg_dump -U app -d app -Fc > ${replacement}/.snapshots/${archiveId}/db.dump; cd ${root}; docker compose down --remove-orphans`,
      );
      save("replacement/compose.yaml", targetText.replaceAll(root, replacement));
      save("replacement/machine-id", sha256Hex(app + "-replacement").slice(0, 32) + "\n");
      const coldPlan = DeployPlanSchema.parse({
        ...plan,
        deployment: { ...plan.deployment, postgresDataGenerations: { db: rehearsal } },
      });
      const host: ScriptHost = {
        server: "app",
        name: "replacement",
        where: "on the replacement host",
        audit: "app",
        local: false,
        run: async (cmd, timeoutMs) => {
          const mapped = cmd
            .replaceAll(`/srv/data/${app}`, replacement)
            .replaceAll("/etc/machine-id", replacement + "/machine-id");
          const response = await remote.run("sh -s", {
            input:
              `cd ${replacement}\npython3() { docker run -i --rm --network none --read-only --entrypoint python3 ${IMAGES.python.ref} "$@"; }\n` +
              mapped,
            timeoutMs,
          });
          if (response.exitCode !== 0 && cmd.includes("echo present"))
            throw new Error("Replacement fixture preflight: " + response.stderr);
          return response;
        },
      };
      const missing = await host.run("docker compose up -d --no-deps --pull never db", 30000);
      expect(missing.exitCode).not.toBe(0);
      const target = await coldPostgresPlan(host, coldPlan, "db", archiveId);
      if (!target?.archive) throw new Error("No replacement snapshot digest.");
      const coldRun = await host.run(coldPostgresScript(coldPlan, archiveId, target), 300000);
      expect(coldRun.exitCode, coldRun.stderr).toBe(0);
      expect(coldRun.stdout.trim()).toMatch(/^restored [a-f0-9]{64}$/);
      expect(await coldPostgresPlan(host, coldPlan, "db", archiveId)).toBeUndefined();
      await shell(
        `cd ${replacement}; docker compose up -d --no-deps --pull never db; n=0; until docker exec ${dbName} pg_isready -q -h 127.0.0.1 -U app -d app; do n=$((n+1)); test "$n" -lt 120 || exit 1; sleep 1; done`,
      );
      expect(sql("SELECT body FROM notes ORDER BY id")).toBe(
        "initial\nafter-online-rehearsal\nfirst-target-write",
      );
      expect(sql("SET ROLE app_runtime; SELECT body FROM notes ORDER BY id")).toBe("initial");
      expect(sql("SET ROLE app_runtime; SELECT tag FROM labels ORDER BY id")).toBe(
        "čaša\n東京\nüber\nnaïve",
      );
      await shell(
        `test -f ${replacement}/db && test -s ${root}/db.original-${second.hash}/PG_VERSION`,
      );
      const signature = () => shell(`final=${dbName}; ${databaseFingerprint('"$final"')}`);
      const intact = await signature();
      sql("ALTER TABLE notes DROP CONSTRAINT notes_pkey CASCADE");
      expect(await signature()).not.toBe(intact);
    } finally {
      await remote.run("sh -s", {
        input: `cd ${root}; docker compose down --volumes --remove-orphans >/dev/null`,
      });
      for (const label of [
        ...attempts.map((h) => "dev.opscrew.postgres-cutover=" + h),
        ...(rehearsal ? ["dev.opscrew.postgres-rebuild=" + rehearsal] : []),
      ]) {
        for (const id of docker(["ps", "-aq", "--filter", "label=" + label])
          .split(/\s+/)
          .filter(Boolean))
          docker(["rm", "-fv", id]);
      }
      docker(["volume", "rm", volume]);
    }
  },
  1000000,
);
