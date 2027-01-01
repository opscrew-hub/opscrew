import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RemoteExec } from "@opscrew/contracts";
import { sha256Hex } from "@opscrew/core";
import { fakeSecret } from "@opscrew/core/testing";
import {
  IMAGES,
  loginsSetup,
  migratedPostgresMounts,
  OWNER_PASSWORD_ENV,
  RUNTIME_PASSWORD_ENV,
} from "@opscrew/iac-templates";
import { DeployPlanSchema, postgresGenerationFolder } from "@opscrew/plan-schema";
import { expect, it } from "vitest";
import { stringify } from "yaml";
import { testPlan } from "../testing";
import { rebuildPaths, rebuildPlan } from "./postgres-rebuild";
import { inspectStockConfig, privateConfigFence, StockConfig } from "./postgres-rebuild-config";
import { cutoverScript } from "./postgres-rebuild-cutover";
import { lookForRebuild } from "./postgres-rebuild-host";
import { generationRecord } from "./postgres-rebuild-layout";
import { postgresSnapshotScripts } from "./postgres-rebuild-release";
import { preparedArchive, prepareRebuild } from "./postgres-rebuild-remote";
import type { PendingPostgresRelease } from "./postgres-rebuild-stage";
import { postgresWindow } from "./postgres-rebuild-window";

// Use a disposable native Linux Docker host. Never forward the developer's Docker socket.
const yes =
  process.env.OPSCREW_DOCKER_TESTS === "1" &&
  process.platform === "linux" &&
  process.getuid?.() !== 0 &&
  spawnSync("sudo", ["-n", "true"]).status === 0 &&
  spawnSync("docker", ["version"], { stdio: "ignore" }).status === 0;
function docker(args: string[], input = "") {
  const p = spawnSync("docker", args, { input, encoding: "utf8", timeout: 180000 });
  if (p.status !== 0)
    throw new Error(`Disposable Docker fixture ${args[0]}: ${p.stderr.slice(-700)}`);
  return p.stdout.trim();
}

const hostBash =
  process.platform === "win32" && existsSync("C:/Program Files/Git/usr/bin/bash.exe")
    ? "C:/Program Files/Git/usr/bin/bash.exe"
    : "bash";
it.skipIf(
  process.env.OPSCREW_DOCKER_TESTS !== "1" ||
    spawnSync("docker", ["version"], { stdio: "ignore" }).status !== 0,
)(
  "the stock database owner can retire and restore only the exact verified config",
  () => {
    const name = "cfg" + randomBytes(4).toString("hex"),
      volume = name + "-pg";
    docker(["volume", "create", volume]);
    const mount = docker(["volume", "inspect", "-f", "{{.Mountpoint}}", volume]);
    const approved = sha256Hex(name),
      original = "/srv/data/" + name + "/db";
    const shell = (script: string) =>
      spawnSync(hostBash, ["-s"], {
        input:
          "set -eu\nexport PATH=/usr/bin:/bin:$PATH\n" + script.replaceAll(original, mount) + "\n",
        encoding: "utf8",
        timeout: 90000,
        env: { ...process.env, MSYS_NO_PATHCONV: "1", MSYS2_ARG_CONV_EXCL: "*" },
      });
    try {
      const id = docker([
        "run",
        "-d",
        "--name",
        name,
        "--network",
        "none",
        "--restart",
        "no",
        "--mount",
        `type=volume,source=${volume},target=/var/lib/postgresql/data`,
        "-e",
        "POSTGRES_USER=app",
        "-e",
        "POSTGRES_DB=app",
        "-e",
        "POSTGRES_HOST_AUTH_METHOD=trust",
        IMAGES.postgres.ref,
      ]);
      const ready = () =>
        shell(
          `n=0; until docker exec ${id} pg_isready -q -h 127.0.0.1 -U app -d app; do n=$((n+1)); test "$n" -lt 60 || exit 1; sleep 1; done`,
        );
      {
        const r = ready();
        expect(r.status, r.stderr).toBe(0);
      }
      docker([
        "exec",
        id,
        "psql",
        "-Xq",
        "-U",
        "app",
        "-d",
        "app",
        "-c",
        "CREATE TABLE retained AS SELECT 1 AS value",
      ]);
      const proof = shell(inspectStockConfig(id).join("\n"));
      expect(proof.status, proof.stderr).toBe(0);
      const [, uid, gid, inode, digest, support] = proof.stdout.trim().split(" ");
      const config = StockConfig.parse({ uid, gid, inode, digest, support });
      docker(["stop", "-t", "30", id]);
      expect(
        shell(
          privateConfigFence(
            original,
            approved,
            { ...config, digest: sha256Hex("changed") },
            "retire",
            IMAGES.postgres.ref,
          ),
        ).status,
      ).not.toBe(0);
      const renameCrash = privateConfigFence(
        original,
        approved,
        config,
        "retire",
        IMAGES.postgres.ref,
      ).replace("elif state != (False, True):", "    os._exit(27)\nelif state != (False, True):");
      const interrupted = shell(renameCrash);
      expect(interrupted.status, interrupted.stderr).toBe(27);
      for (let i = 0; i < 2; i++) {
        const sealed = shell(
          privateConfigFence(original, approved, config, "retire", IMAGES.postgres.ref),
        );
        expect(sealed.status, sealed.stderr).toBe(0);
      }
      docker(["start", id]);
      expect(Number(docker(["wait", id]))).toBeGreaterThan(0);
      const logs = spawnSync("docker", ["logs", id], { encoding: "utf8" });
      expect(logs.status).toBe(0);
      expect(logs.stdout + logs.stderr).toMatch(
        /could not access the server configuration file.*No such file/i,
      );
      expect(
        shell(
          privateConfigFence(
            original,
            sha256Hex("different window"),
            config,
            "restore",
            IMAGES.postgres.ref,
          ),
        ).status,
      ).not.toBe(0);
      for (let i = 0; i < 2; i++) {
        const back = shell(
          privateConfigFence(original, approved, config, "restore", IMAGES.postgres.ref),
        );
        expect(back.status, back.stderr).toBe(0);
      }
      docker(["start", id]);
      {
        const r = ready();
        expect(r.status, r.stderr).toBe(0);
      }
      expect(shell(inspectStockConfig(id).join("\n")).stdout.trim()).toBe(proof.stdout.trim());
      expect(
        docker([
          "exec",
          id,
          "psql",
          "-XqAt",
          "-U",
          "app",
          "-d",
          "app",
          "-c",
          "SELECT value FROM retained",
        ]),
      ).toBe("1");
    } finally {
      spawnSync("docker", ["rm", "-fv", name], { stdio: "ignore" });
      spawnSync("docker", ["volume", "rm", volume], { stdio: "ignore" });
    }
  },
  240000,
);
it.skipIf(!yes)(
  "protects the stopped private-layout cluster and recovers before and after the first target write under the deploy login",
  async () => {
    const app = "2lay" + randomBytes(4).toString("hex"),
      db = app + "-db";
    const base = testPlan({ deployed: true });
    const plan = DeployPlanSchema.parse({
      ...base,
      app: { ...base.app, name: app },
      processes: {
        ...base.processes,
        workers: ["worker", "probe"].map((name) => ({
          name,
          command: "sleep 3600",
          source: "user",
          count: 1,
        })),
      },
      services: base.services.map((s) =>
        s.kind === "postgres"
          ? { ...s, version: "17", options: { extensions: ["vector"], logins: "separate" } }
          : s,
      ),
    });
    const service = plan.services.find((s) => s.kind === "postgres")!;
    const rootPrefix = join(realpathSync(tmpdir()), "opscrew-private-pg-");
    const files = mkdtempSync(rootPrefix);
    const translate = (s: string) => s.replaceAll(/(?<![a-z0-9./_-])\/srv(?=\/)/gi, files + "/srv");
    const dirname = `/srv/apps/${app}`,
      src = `/srv/data/${app}/db`,
      privateSlot = rebuildPaths(plan, service, "private").candidate;
    const created: string[] = [];
    try {
      const shellFor = (administrator: boolean): RemoteExec => ({
        host: "localhost",
        async run(command, opts) {
          // Only disposable directory setup runs as an administrator. Product scripts execute as
          // the ordinary CI runner account, using the real host shell and Docker Compose client.
          const guarded =
            command === "sh -s"
              ? `trap 'echo "Disposable shell stopped at line $LINENO" >&2' ERR\n` +
                translate(opts?.input ?? "")
              : opts?.input;
          const proc = spawnSync(
            administrator ? "sudo" : command === "sh -s" ? "bash" : "sh",
            administrator
              ? ["-n", "sh", "-c", translate(command)]
              : command === "sh -s"
                ? ["-Es"]
                : ["-c", translate(command)],
            { input: guarded, encoding: "utf8", timeout: opts?.timeoutMs ?? 300000 },
          );
          return {
            exitCode: proc.status ?? (proc.signal === "SIGKILL" ? 137 : 1),
            stdout: proc.stdout ?? "",
            stderr: proc.stderr ?? "",
            ...(proc.error ? { timedOut: true } : {}),
          };
        },
      });
      const root = shellFor(true),
        deploy = shellFor(false);
      const shell = async (user: RemoteExec, command: string, input?: string) => {
        const r = await user.run(command, input === undefined ? undefined : { input });
        if (r.exitCode !== 0)
          throw new Error(`Disposable host returned ${r.exitCode}: ${r.stderr.slice(-600)}`);
        return r.stdout.trim();
      };
      await shell(
        root,
        `set -eu; mkdir -p '${dirname}' '${src}' '/srv/data/other'; chmod 755 /srv/data/${app} /srv/data/other; chown ${process.getuid!()} /srv/data '${dirname}'; chmod 750 /srv/data '${dirname}'`,
      );
      const write = (name: string, value: string) =>
        shell(deploy, `cd '${dirname}'; umask 077; cat > ${name}`, value);
      await write(
        "db.env",
        [
          "POSTGRES_USER=app",
          "POSTGRES_DB=app",
          ...["POSTGRES_PASSWORD", OWNER_PASSWORD_ENV, RUNTIME_PASSWORD_ENV].map(
            (k) => k + "=" + fakeSecret("generic-password", app + k),
          ),
        ].join("\n") + "\n",
      );
      const sourceSchema = {
        name: app,
        services: {
          app: {
            init: true,
            image: IMAGES.busybox.ref,
            command: ["sleep", "3600"],
            restart: "unless-stopped",
          },
          worker: {
            init: true,
            image: IMAGES.busybox.ref,
            command: ["sleep", "3600"],
            restart: "on-failure:3",
          },
          probe: {
            init: true,
            image: IMAGES.busybox.ref,
            command: ["sleep", "3600"],
            restart: "always",
          },
          db: {
            container_name: db,
            image: IMAGES.postgres.ref,
            env_file: ["db.env"],
            restart: "unless-stopped",
            volumes: [`${src}:/var/lib/postgresql/data`],
          },
        },
      };
      const sourceYaml = translate(stringify(sourceSchema));
      await write("compose.yaml", sourceYaml);
      await shell(deploy, `cd '${dirname}'; docker compose up --no-build -d >/dev/null`);
      const sql = (query: string) =>
        docker(
          ["exec", "-i", db, "psql", "-XqAt", "-v", "ON_ERROR_STOP=1", "-U", "app", "-d", "app"],
          query,
        );
      const ready = () =>
        shell(
          deploy,
          `n=0; until docker exec ${db} pg_isready -q -h 127.0.0.1 -U app -d app; do n=$((n+1)); test "$n" -lt 120 || exit 1; sleep 1; done`,
        );
      await ready();
      sql("CREATE TABLE contents(id integer PRIMARY KEY); INSERT INTO contents VALUES (1);");
      docker(["exec", db, "sh", "-ec", loginsSetup("db")]);
      const started = docker(["inspect", "-f", "{{.State.StartedAt}}", db]);
      const facts = (
        await lookForRebuild(
          deploy,
          {
            app,
            service: "db",
            dataDir: src,
            candidate: src + ".pgvector-17",
            dump: `/srv/data/${app}/.opscrew-rebuild-db.dump`,
            privateCandidate: privateSlot,
          },
          (v) => v,
        )
      ).facts;
      expect(facts?.layout).toBe("private");
      if (!facts) throw new Error("Missing database fixture.");
      const input = {
        plan,
        environment: "prod",
        change: { service, recorded: [], planned: ["vector"] },
        facts,
      };
      const rehearsal = rebuildPlan(input).hash,
        generation = generationRecord(rehearsal, "private");
      created.push("opscrew-pgrebuild-" + rehearsal.slice(0, 20));
      const archive = await prepareRebuild(deploy, input, rehearsal);
      const identity = (path: string) => shell(root, `stat -c '%d:%i:%u:%a' '${path}'`);
      const originalInode = await identity(src),
        parentInode = await identity(`/srv/data/${app}`);
      expect(docker(["inspect", "-f", "{{.State.StartedAt}}", db])).toBe(started);
      expect(await preparedArchive(deploy, input, rehearsal)).toBe(archive);
      expect(postgresGenerationFolder(app, "db", generation)).toBe(
        privateSlot + "/live-" + rehearsal,
      );
      sql("INSERT INTO contents VALUES (2)");
      const snapshots = postgresSnapshotScripts(plan, "db", []);
      await write("snapshot.sh", snapshots.source);
      const target = translate(
        stringify({
          ...sourceSchema,
          services: {
            ...sourceSchema.services,
            db: {
              ...sourceSchema.services.db,
              image: IMAGES.pgvector.ref,
              volumes: migratedPostgresMounts(app, "db", generation),
            },
          },
        }),
      );
      const commit = "a".repeat(40);
      const pending: PendingPostgresRelease = {
        app,
        environment: "prod",
        service: "db",
        branch: "main",
        stage: sha256Hex(app),
        rehearsal,
        archive,
        sourceCompose: sha256Hex(sourceYaml),
        targetCompose: sha256Hex(target),
        targetPlan: sha256Hex("plan"),
        workflow: sha256Hex("workflow"),
        sourceWorkflow: sha256Hex("source workflow"),
        workflowChanges: [],
        snapshot: { source: sha256Hex(snapshots.source), target: sha256Hex(snapshots.target) },
        base: commit,
        source: facts,
      };
      const record = sha256Hex("fixture-checkpoint");
      await write(".opscrew-postgres-release.json", "fixture-checkpoint");
      let first = await postgresWindow(deploy, input, pending, {
        commit,
        image: IMAGES.pgvector.ref,
      });
      expect(first.config?.uid).not.toBe("0");
      const register = (h: string) =>
        created.push("opscrew-frozen-" + h.slice(0, 20), "opscrew-final-" + h.slice(0, 20));
      register(first.hash);
      let normal = cutoverScript(input, pending, first, target, { record });
      expect(first.writers.map((w) => w.service).sort()).toEqual(["app", "db", "probe", "worker"]);
      await shell(
        deploy,
        `cd '${dirname}'; docker compose up -d --no-deps --scale worker=2 worker`,
      );
      const changed = await deploy.run("sh -s", { input: normal, timeoutMs: 30000 });
      expect(changed.stderr).toContain("approved database writers changed");
      expect(docker(["inspect", "-f", "{{.State.Running}}", db])).toBe("true");
      await shell(
        deploy,
        `cd '${dirname}'; docker compose up -d --no-deps --scale worker=1 worker`,
      );

      const work = (h: string) => `${privateSlot}/cutover-${h}`;
      const verifyArchive = async (h: string) => {
        const folder = work(h);
        const config = first.config!;
        await shell(
          deploy,
          `cd '${folder}'; test "$(stat -c %u:%a pristine.tar)" = "$(id -u):600" && sha256sum -c pristine.sha256 >/dev/null && test "$(tar -xOf pristine.tar ./postgresql.conf | sha256sum | cut -d ' ' -f 1)" = '${config.digest}' && test "$(tar -xOf pristine.tar ./global/pg_control | sha256sum | cut -d ' ' -f 1)" = "$(cut -d ' ' -f 1 source-control)"`,
        );
      };
      // Lose the workstation with a partial pristine tar, after durably completing the tar
      // before the fence, or after starting the temporary offline clone. Each window is distinct.
      const extraction = () => {
        const command = normal
          .split("\n")
          .find(
            (line) =>
              line.startsWith("docker run -i ") && line.includes("--name opscrew-pgextract-"),
          );
        if (!command) throw Error("The extraction command is missing from the test window.");
        return command;
      };
      for (const [marker, archiveComplete, interruptExtraction] of [
        ['test -s "$work/pristine.partial"', false],
        ['sha256sum "$work/pristine.tar" > "$work/pristine.sha256"', true],
        ["docker volume create --label", true, true],
        ['docker start "$frozen" > /dev/null; ready "$frozen"', true],
      ] as const) {
        register(first.hash);
        const boundary = archiveComplete
          ? normal.indexOf("\n", normal.indexOf(marker))
          : normal.indexOf(marker);
        expect(boundary).toBeGreaterThan(0);
        // Hold a real volume user open to reproduce an interrupted extraction.
        const held = interruptExtraction
          ? extraction()
              .replace("docker run -i ", "docker run -d ")
              .replace(/ -ec '.+$/, " -c 'sleep 90' >/dev/null")
          : "";
        const crashScript =
          normal.slice(0, boundary) +
          "\n" +
          held +
          '\nkill -KILL "$$" "$BASHPID"\n' +
          normal.slice(boundary);
        const result = await deploy.run("sh -s", { input: crashScript, timeoutMs: 300000 });
        expect(result.exitCode, result.stderr).toBe(137);
        if (archiveComplete) await verifyArchive(first.hash);
        expect(await shell(deploy, "sh -s", normal)).toBe(`window ${first.hash} recovered`);
        expect(await shell(deploy, "sh -s", normal)).toBe(`window ${first.hash} recovered`);
        expect(sql("SELECT count(*) FROM contents")).toBe("2");
        expect(
          docker([
            "volume",
            "ls",
            "-q",
            "--filter",
            "label=dev.opscrew.postgres-cutover=" + first.hash,
          ]),
        ).toBe("");
        const resumed = await postgresWindow(
          deploy,
          input,
          pending,
          { commit, image: IMAGES.pgvector.ref },
          first.hash,
        );
        expect(resumed.config).toEqual(first.config);
        first = resumed;
        normal = cutoverScript(input, pending, first, target, { record });
      }
      register(first.hash);
      // Simulate workstation loss after sealing but before starting the isolated copy.
      const early = normal.replace(
        'volumes="$(docker volume ls -q)"; if printf',
        () => 'kill -KILL "$$" "$BASHPID"\nvolumes="$(docker volume ls -q)"; if printf',
      );
      const crash = await deploy.run("sh -s", { input: early, timeoutMs: 300000 });
      expect(crash.exitCode, crash.stderr).toBe(137);
      for (const writer of first.writers.filter((w) => w.service !== "db")) {
        expect(
          docker([
            "inspect",
            "-f",
            "{{.State.Running}} {{.HostConfig.RestartPolicy.Name}}",
            writer.id,
          ]),
        ).toBe("false no");
      }
      expect(await identity(src)).toBe(originalInode);
      const previousConfig = first.config!;
      const readonlyMount = translate(
        `type=bind,source=${src},target=/var/lib/postgresql/data,readonly`,
      );
      const staleCompose = stringify({
        services: {
          old: {
            image: IMAGES.postgres.ref,
            user: previousConfig.uid + ":" + previousConfig.gid,
            network_mode: "none",
            cap_drop: ["ALL"],
            security_opt: ["no-new-privileges"],
            volumes: [
              {
                type: "bind",
                source: translate(src),
                target: "/var/lib/postgresql/data",
                bind: { create_host_path: false },
              },
            ],
          },
        },
      });
      await write("stale.yml", staleCompose);
      const stale = await deploy.run(
        `cd '${dirname}'; docker compose -p ${app}stale -f stale.yml up --abort-on-container-exit --exit-code-from old`,
        { timeoutMs: 30000 },
      );
      expect(stale.exitCode).not.toBe(0);
      expect(stale.stdout + stale.stderr).toMatch(
        /could not access the server configuration file.*No such file/i,
      );
      expect(
        docker([
          "run",
          "--rm",
          "--network",
          "none",
          "--read-only",
          "--cap-drop",
          "ALL",
          "--user",
          previousConfig.uid + ":" + previousConfig.gid,
          "--mount",
          readonlyMount,
          "--entrypoint",
          "cat",
          IMAGES.postgres.ref,
          "/var/lib/postgresql/data/PG_VERSION",
        ]),
      ).toBe("17");
      const retained = privateSlot + "/returned-" + first.hash;
      await shell(deploy, `ln -s nonexistent '${retained}'`);
      expect((await deploy.run("sh -s", { input: normal })).exitCode).not.toBe(0);
      await shell(deploy, `test -L '${retained}' && unlink '${retained}'`);
      expect(await shell(deploy, "sh -s", normal)).toBe(`window ${first.hash} recovered`);
      await ready();
      expect(sql("SELECT count(*) FROM contents")).toBe("2");
      await shell(
        deploy,
        `test "$(stat -c '%d:%i' '${privateSlot}/returned-${first.hash}')" = "$(cat '${work(first.hash)}/result.identity')" && test ! -e '${work(first.hash)}/returned-generation'`,
      );
      const second = await postgresWindow(
        deploy,
        input,
        pending,
        { commit, image: IMAGES.pgvector.ref },
        first.hash,
      );
      register(second.hash);
      expect(second.config).toEqual(first.config);
      const forward = cutoverScript(input, pending, second, target, { record });
      const after = forward.replace(
        'wait_db "$current" || return 1',
        `wait_db "$current" || return 1; docker exec "$current" psql -Xq -U app -d app -c 'INSERT INTO contents VALUES (3)'; exit 47`,
      );
      const stopped = await deploy.run("sh -s", { input: after, timeoutMs: 300000 });
      expect(stopped.exitCode, stopped.stderr).toBe(47);
      expect(await shell(deploy, "sh -s", forward)).toBe(`window ${second.hash} live`);
      await verifyArchive(first.hash);
      await verifyArchive(second.hash);
      expect(
        docker([
          "volume",
          "ls",
          "-q",
          "--filter",
          "label=dev.opscrew.postgres-cutover=" + second.hash,
        ]),
      ).toBe("");
      expect(sql("SELECT count(*) FROM contents")).toBe("3");
      expect(sql("SELECT extname FROM pg_extension WHERE extname='vector'")).toBe("vector");
      for (const writer of first.writers.filter((w) => w.service !== "db")) {
        expect(
          docker([
            "inspect",
            "-f",
            "{{.State.Running}} {{.HostConfig.RestartPolicy.Name}} {{.HostConfig.RestartPolicy.MaximumRetryCount}}",
            writer.id,
          ]),
        ).toBe(`true ${writer.policy} ${writer.retries}`);
      }
      expect(await identity(src)).toBe(originalInode);
      expect(await identity(`/srv/data/${app}`)).toBe(parentInode);
      await shell(deploy, `test ! -w '/srv/data/${app}' && test ! -w /srv/data/other`);
    } finally {
      for (const label of [app, app + "stale"])
        for (const id of docker([
          "ps",
          "-aq",
          "--filter",
          "label=com.docker.compose.project=" + label,
        ])
          .split(/\s+/)
          .filter(Boolean))
          spawnSync("docker", ["rm", "-fv", id], { stdio: "ignore" });
      for (const name of [...created, db])
        spawnSync("docker", ["rm", "-fv", name], { stdio: "ignore" });
      spawnSync("docker", ["network", "rm", app + "_default"], { stdio: "ignore" });
      if (files.startsWith(rootPrefix) && realpathSync(files) === files)
        spawnSync("sudo", ["-n", "find", "-P", files, "-xdev", "-depth", "-delete"], {
          stdio: "ignore",
        });
    }
  },
  800_000,
);
