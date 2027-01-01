// biome-ignore-all lint/suspicious/noTemplateCurlyInString: bash and GitHub Actions syntax in expected lines, not JavaScript templates.
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { findExecutable } from "@opscrew/core";
import type { DeployPlan, PlanService } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { parse, parseDocument } from "yaml";
import { testContext, testPlan } from "../__fixtures__/plans";
import { GRAFANA_CLOUD, observabilityPlan } from "../addons/__fixtures__/plans";
import { renderContext, serviceRotation } from "../catalog";
import { withLogins } from "../catalog/__fixtures__/plans";
import { loginsCheck, loginsLoad } from "../catalog/postgres-logins";
import { portainerTestPlan } from "../portainer-target/__fixtures__/plans";
import { previewPlan } from "../previews/__fixtures__/plans";
import { shellQuote } from "../runtime/services";
import { workflowWithScripts } from "./__fixtures__/deploy-scripts";
import { inEnvironment, localhostPlan, serverPlan, splitPlan } from "./__fixtures__/plans";
import { fakeBin, runSh, shWorks, write } from "./__fixtures__/sh";
import { DEPLOY_SECRETS, deploySecretNamesFor, maskFileScript } from "./index";
import { renderPreviewWorkflow } from "./preview";
import { type RotateStep, renderRotateScript, rotateEnvFiles } from "./rotate";
import { RELEASE_DB_ENV } from "./shared";
import { snapshotScript } from "./snapshot-script";
import {
  databaseCount,
  onlineCopy,
  partRestore,
  snapshotFunctions,
  snapshotParts,
} from "./snapshots";

const ctx = { ...testContext(), localhost: { hostname: "shop.localhost" } };
const workflow = (plan: DeployPlan) => workflowWithScripts(plan, ctx).content;

describe("the release's env file, release.db.env (047)", () => {
  it("is a deploy secret for a plan with a PostgreSQL's own logins only", () => {
    for (const base of [serverPlan(), localhostPlan()]) {
      const before = deploySecretNamesFor(base);
      const after = deploySecretNamesFor(withLogins(base));
      expect(before).not.toContain(RELEASE_DB_ENV.secret);
      const at = after.indexOf(DEPLOY_SECRETS.appEnv) + 1;
      expect(after[at]).toBe("OPSCREW_RELEASE_DB_ENV");
      expect([...after.slice(0, at), ...after.slice(at + 1)]).toEqual(before);
    }
    // A Portainer stack's release reads the owner's password from the stack's own variables.
    const portainer = portainerTestPlan({ postgres: true });
    expect(deploySecretNamesFor(withLogins(portainer))).toEqual(deploySecretNamesFor(portainer));
  });

  it("is written owner-only next to app.env, from its deploy secret", () => {
    const content = workflow(withLogins(serverPlan()));
    const lines = content.split("\n");
    const app = lines.findIndex((line) => line.includes("cat > /srv/apps/shop/.upload/app.env"));
    expect(lines[app + 1]?.trim()).toBe(
      `printf '%s\\n' "\${OPSCREW_RELEASE_DB_ENV}" | ssh "\${ssh_opts[@]}" "deploy@\${HOST}" 'umask 077 && cat > /srv/apps/shop/.upload/release.db.env' || upload_failed`,
    );
    expect(content).toContain(
      "    OPSCREW_RELEASE_DB_ENV: ${{ secrets.OPSCREW_RELEASE_DB_ENV }}\n",
    );
    // Another environment's own secret.
    const staging = workflow(withLogins(inEnvironment(serverPlan(), { name: "staging" })));
    expect(staging).toContain(
      "    OPSCREW_RELEASE_DB_ENV: ${{ secrets.OPSCREW_STAGING_RELEASE_DB_ENV }}\n",
    );
  });

  it("is written by the deploy on this computer too", () => {
    const content = workflow(withLogins(inEnvironment(localhostPlan(), { runner: "local" })));
    expect(content).toContain(
      `printf '%s\\n' "\${OPSCREW_RELEASE_DB_ENV}" | (umask 077 && cat > "$dir"/.upload/release.db.env)`,
    );
  });

  it("stops before replacing any credential files when OPSCREW_RELEASE_DB_ENV is absent or empty", () => {
    type Step = { name?: string; run?: string; env?: Record<string, string> };
    const deploySteps = (plan: DeployPlan): Step[] =>
      (parse(workflow(plan)) as { jobs: { deploy: { steps: Step[] } } }).jobs.deploy.steps;
    const uploadRun = (plan: DeployPlan): string =>
      deploySteps(plan).find(
        (step) =>
          step.name === "Upload runtime files and environment" ||
          step.name === "Copy the runtime files and environment into the app's folder",
      )?.run ?? "";

    // Prod SSH deploy: guard runs before mkdir/scp/app.env/release.db.env and never echoes the value.
    const prodRun = uploadRun(withLogins(serverPlan()));
    expect(prodRun).toContain(
      `::error::The deploy secret OPSCREW_RELEASE_DB_ENV is missing or empty, so OpsCrew stopped before replacing any credential files. Run \\\`opscrew provision\\\` again to restore it, then deploy again.`,
    );
    expect(prodRun.indexOf("OPSCREW_RELEASE_DB_ENV")).toBeLessThan(
      prodRun.indexOf("mkdir -p /srv/apps/shop"),
    );
    expect(prodRun.indexOf("OPSCREW_RELEASE_DB_ENV")).toBeLessThan(
      prodRun.indexOf("cat > /srv/apps/shop/.upload/app.env"),
    );
    for (const line of prodRun
      .split("\n")
      .filter((entry) => /\$\{?OPSCREW_RELEASE_DB_ENV/.test(entry))) {
      expect(line.trim()).toMatch(
        /^(if \[\[ "\$\{OPSCREW_RELEASE_DB_ENV:-\}" != \*\[!\[:space:\]\]\* \]\]; then|printf '%s\\n' "\$\{OPSCREW_RELEASE_DB_ENV\}" \| )/,
      );
    }

    // Named environment and further app name the scoped secret and exact provision command.
    const stagingRun = uploadRun(withLogins(inEnvironment(serverPlan(), { name: "staging" })));
    expect(stagingRun).toContain("OPSCREW_STAGING_RELEASE_DB_ENV");
    expect(stagingRun).toContain("opscrew provision --env staging");

    const apiBase = serverPlan();
    const apiStaging = withLogins(
      inEnvironment(
        { ...apiBase, app: { ...apiBase.app, key: "api", name: "api-staging" } },
        { name: "staging" },
      ),
    );
    const apiRun = uploadRun(apiStaging);
    expect(apiRun).toContain("OPSCREW_API_STAGING_RELEASE_DB_ENV");
    expect(apiRun).toContain("opscrew provision --app api --env staging");

    // Multi-server deploy checks before extra servers' credential files are touched too.
    const splitSteps = deploySteps(withLogins(splitPlan()));
    const preflightAt = splitSteps.findIndex(
      (step) => step.name === "Check that the release migration login secret is set",
    );
    const extraAt = splitSteps.findIndex((step) => step.name?.includes("server data"));
    expect(preflightAt).toBeGreaterThan(-1);
    expect(preflightAt).toBeLessThan(extraAt);
  });

  const BASH_BIN = findExecutable("bash");
  it.skipIf(!BASH_BIN)(
    "executes the upload guard: aborts with zero writes on absent/empty payload, writes cleanly on valid payload",
    () => {
      const bash = BASH_BIN as string;
      type Step = { name?: string; run?: string };
      const getUpload = (plan: DeployPlan): string => {
        const steps = (parse(workflow(plan)) as { jobs: { deploy: { steps: Step[] } } }).jobs.deploy
          .steps;
        const step = steps.find(
          (entry) =>
            entry.name === "Upload runtime files and environment" ||
            entry.name === "Copy the runtime files and environment into the app's folder",
        );
        expect(step?.run).toBeDefined();
        return step?.run as string;
      };

      const dir = mkdtempSync(join(tmpdir(), "opscrew-release-db-env-"));
      try {
        // 1. Remote SSH upload script with stubbed ssh & scp functions that record every call and stdin write.
        const sshLog = join(dir, "ssh.log");
        const remoteDir = join(dir, "remote");
        mkdirSync(remoteDir, { recursive: true });
        const toPosix = (p: string) => p.replace(/\\/g, "/");
        const stubPrelude = [
          "ssh() {",
          `  printf 'ssh %s\\n' "$*" >> "${toPosix(sshLog)}"`,
          '  local cmd=""',
          '  for arg in "$@"; do cmd="$arg"; done',
          '  case "$cmd" in',
          '    *"cat > /srv/apps/shop/"*)',
          '      local name="${cmd##*cat > /srv/apps/shop/}"',
          '      name="${name%% *}"',
          // The kept values' run id goes in a folder of its own.
          `      mkdir -p "$(dirname "${toPosix(remoteDir)}/$name")"`,
          `      cat > "${toPosix(remoteDir)}/$name"`,
          "      ;;",
          "  esac",
          "  return 0",
          "}",
          "scp() {",
          `  printf 'scp %s\\n' "$*" >> "${toPosix(sshLog)}"`,
          "  return 0",
          "}",
        ].join("\n");

        const baseEnv: NodeJS.ProcessEnv = {
          ...process.env,
          HOST: "203.0.113.10",
          GITHUB_RUN_ID: "4242",
          GITHUB_RUN_ATTEMPT: "1",
          OPSCREW_APP_ENV: "DATABASE_URL=postgres://app:runtime-secret-val@db:5432/app",
          OPSCREW_SERVICE_DB_ENV: "POSTGRES_PASSWORD=admin-secret-val",
        };
        delete baseEnv.OPSCREW_RELEASE_DB_ENV;

        const sshRun = `${stubPrelude}\n${getUpload(withLogins(serverPlan()))}`;

        // Absent, empty, and whitespace-only payloads must fail early with zero ssh/scp calls.
        for (const [label, value] of [
          ["absent", undefined],
          ["empty", ""],
          ["whitespace-only", "  \n\t  "],
        ] as const) {
          writeFileSync(sshLog, "", "utf8");
          const env: NodeJS.ProcessEnv = { ...baseEnv };
          if (value !== undefined) env.OPSCREW_RELEASE_DB_ENV = value;
          const res = spawnSync(bash, ["-s"], { cwd: dir, env, input: sshRun, encoding: "utf8" });
          expect(res.status, label).not.toBe(0);
          const output = `${res.stdout ?? ""}\n${res.stderr ?? ""}`;
          expect(output, label).toContain("OPSCREW_RELEASE_DB_ENV");
          expect(output, label).toContain("opscrew provision");
          expect(output, label).not.toContain("runtime-secret-val");
          expect(readFileSync(sshLog, "utf8"), `${label} must not touch server`).toBe("");
        }

        // Valid payload writes app.env and release.db.env without logging secret values.
        const validRelease = "DATABASE_URL=postgres://app_owner:owner-secret-val@db:5432/app";
        writeFileSync(sshLog, "", "utf8");
        const ok = spawnSync(bash, ["-s"], {
          cwd: dir,
          env: { ...baseEnv, OPSCREW_RELEASE_DB_ENV: validRelease },
          input: sshRun,
          encoding: "utf8",
        });
        expect(ok.status, ok.stderr).toBe(0);
        expect(`${ok.stdout ?? ""}\n${ok.stderr ?? ""}`).not.toContain("owner-secret-val");
        expect(`${ok.stdout ?? ""}\n${ok.stderr ?? ""}`).not.toContain("runtime-secret-val");
        expect(readFileSync(join(remoteDir, ".upload/app.env"), "utf8").trim()).toBe(
          baseEnv.OPSCREW_APP_ENV,
        );
        expect(readFileSync(join(remoteDir, ".upload/release.db.env"), "utf8").trim()).toBe(
          validRelease,
        );

        // Shared-login workflow continues to succeed with no OPSCREW_RELEASE_DB_ENV set.
        const sharedRun = `${stubPrelude}\n${getUpload(serverPlan())}`;
        const sharedOk = spawnSync(bash, ["-s"], {
          cwd: dir,
          env: baseEnv,
          input: sharedRun,
          encoding: "utf8",
        });
        expect(sharedOk.status, sharedOk.stderr).toBe(0);

        // 2. Local runner upload script preserves existing app.env and release.db.env on missing secret.
        const localApps = join(dir, "apps");
        const localEdge = join(dir, "edge");
        const shopDir = join(localApps, "shop");
        const runtimeSrc = join(dir, "opscrew", "runtime");
        mkdirSync(shopDir, { recursive: true });
        mkdirSync(localEdge, { recursive: true });
        mkdirSync(join(runtimeSrc, "edge"), { recursive: true });
        writeFileSync(join(runtimeSrc, "compose.yaml"), "services: {}\n", "utf8");
        writeFileSync(join(shopDir, "app.env"), "EXISTING=app\n", "utf8");
        writeFileSync(join(shopDir, "release.db.env"), "EXISTING=release\n", "utf8");

        const localRun = getUpload(withLogins(inEnvironment(localhostPlan(), { runner: "local" })));
        const localFail = spawnSync(bash, ["-s"], {
          cwd: dir,
          env: {
            ...baseEnv,
            OPSCREW_APPS_DIR: toPosix(localApps),
            OPSCREW_EDGE_DIR: toPosix(localEdge),
            OPSCREW_RELEASE_DB_ENV: "",
          },
          input: localRun,
          encoding: "utf8",
        });
        expect(localFail.status).not.toBe(0);
        expect(readFileSync(join(shopDir, "app.env"), "utf8")).toBe("EXISTING=app\n");
        expect(readFileSync(join(shopDir, "release.db.env"), "utf8")).toBe("EXISTING=release\n");
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  it("is nowhere in a workflow without logins", () => {
    for (const plan of [serverPlan(), inEnvironment(localhostPlan(), { runner: "local" })]) {
      expect(workflow(plan)).not.toMatch(/release\.db\.env|RELEASE_DB_ENV/);
    }
  });

  it("joins app.env in Grafana Alloy's masking file, so the owner's password is masked too", () => {
    const plan = withLogins(observabilityPlan({ grafanaCloud: GRAFANA_CLOUD }));
    expect(workflow(plan)).toContain(
      `done <<< "$(printf '%s\\n' "\${OPSCREW_APP_ENV:-}" "\${OPSCREW_RELEASE_DB_ENV:-}")"`,
    );
    expect(maskFileScript(plan)).toContain(
      'OPSCREW_RELEASE_DB_ENV="$(cat /srv/apps/shop/release.db.env)"',
    );
    const without = observabilityPlan({ grafanaCloud: GRAFANA_CLOUD });
    expect(maskFileScript(without)).not.toContain("release.db.env");
  });
});

/** `rotate.sh`'s step for each rotation of the plan's PostgreSQL `db`, as `opscrew rotate` would. */
function dbSteps(plan: DeployPlan): RotateStep[] {
  const db = plan.services.find((service) => service.name === "db") as PlanService;
  const ctx = renderContext(plan, db);
  return serviceRotation(db).secrets.map((rotation) => ({
    service: db.name,
    envFile: `${db.name}.env`,
    mode: rotation.mode,
    begin: rotation.begin(ctx),
    finish: rotation.finish(ctx),
    recreate: rotation.recreate,
    secrets: rotation.secrets,
  }));
}

describe("rotating the two logins' passwords (047)", () => {
  const plan = withLogins(testPlan());
  const [password, owner, runtime] = dbSteps(plan);
  if (password === undefined || owner === undefined || runtime === undefined) {
    throw new Error("PostgreSQL rotates three passwords with logins.");
  }

  it("rewrites db.env and release.db.env for the owner's, db.env and app.env for the runtime's", () => {
    expect(rotateEnvFiles(plan, [owner])).toEqual(["app.env", "release.db.env", "db.env"]);
    expect(rotateEnvFiles(plan, [runtime])).toEqual(["app.env", "db.env"]);
    expect(rotateEnvFiles(plan, [password])).toEqual(["app.env", "db.env"]);
    expect(rotateEnvFiles(plan, [password, owner, runtime])).toEqual([
      "app.env",
      "release.db.env",
      "db.env",
    ]);
    // On an extra server, only the database's own: the release runs on the app's server.
    expect(rotateEnvFiles(plan, [owner], "data")).toEqual(["db.env"]);
  });

  it("never creates the database again", () => {
    const script = renderRotateScript(plan, [password, owner, runtime]).join("\n");
    expect(script).toContain("> release.db.env.new");
    expect(script).not.toMatch(/docker compose up[^\n]* db\b/);
    for (const step of [password, owner, runtime]) expect(step.recreate).toBe(false);
  });
});

describe("snapshots of a PostgreSQL with its own logins (047)", () => {
  const FILE = "/snapshot/db.dump";
  const [part] = snapshotParts(withLogins(testPlan()));
  const [plain] = snapshotParts(testPlan());
  if (part === undefined || plain === undefined) throw new Error("The plan has PostgreSQL.");

  it("records the logins on the database's part only", () => {
    expect(part).toEqual({ ...plain, logins: true });
    expect(plain).not.toHaveProperty("logins");
  });

  it("dumps as the superuser whatever role the database gives its sessions", () => {
    const login = 'export PGPASSWORD="$POSTGRES_PASSWORD"';
    expect(onlineCopy(part, FILE)).toBe(
      `${login} && pg_dump -h db -U app --role=app -Fc -f ${FILE} app`,
    );
    expect(onlineCopy(plain, FILE)).toBe(`${login} && pg_dump -h db -U app -Fc -f ${FILE} app`);
  });

  it("restores with the logins made first, the dump's owners kept and the grants after", () => {
    expect(partRestore(part).load?.(FILE)).toBe(
      `umask 077 && export PGPASSWORD="$POSTGRES_PASSWORD" && ${loginsLoad({ host: "db", file: FILE, setup: true })}`,
    );
    expect(partRestore(plain).load?.(FILE)).toBe(
      `umask 077 && export PGPASSWORD="$POSTGRES_PASSWORD" && psql -X -q -h db -U app -d postgres -v ON_ERROR_STOP=1 -c "DROP DATABASE IF EXISTS app WITH (FORCE)" -c "CREATE DATABASE app OWNER app TEMPLATE template0" && pg_restore -h db -U app -d app --no-owner --single-transaction ${FILE}`,
    );
  });

  it.skipIf(!shWorks())("says what this load left out of the database, and only that", () => {
    const work = mkdtempSync(join(tmpdir(), "opscrew-logins-notes-")).replaceAll("\\", "/");
    try {
      const note = (name: string) =>
        `OpsCrew left out of the database in PostgreSQL db: the settings ${name} (every login). They belong to a login other than app_owner and app_runtime, or PostgreSQL did not let these two make them. If the app needs them, make them again as the superuser.`;
      const plan = withLogins(testPlan());
      write(`${work}/.snapshots/one/db.dump`, "PGDMP");
      write(`${work}/.snapshots/snapshot.log`, `${note("earlier")}\n`);
      fakeBin(work, { docker: '#!/bin/sh\ncat "$WORK/said" >&2; exit "$(cat "$WORK/exit")"' });
      write(`${work}/said`, `ERROR: a row of data\n${note("app.tenant")}\n`);
      const restore = (exit: string) => {
        write(`${work}/exit`, exit);
        const script = [
          "set -eu",
          'cd "$WORK"',
          ...snapshotFunctions(plan, "app", '"$WORK"'),
          "part_restore db one",
        ];
        return runSh(script, [], { WORK: work });
      };
      expect(restore("0")).toMatchObject({ status: 0, output: `${note("app.tenant")}\n` });
      expect(restore("1")).toMatchObject({ status: 1, output: "" });
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  });

  it("counts a drill's tables only once the logins check passes", () => {
    const tables = `psql -X -q -At -h db -U app -d app -c "SELECT COUNT(*) FROM information_schema.tables WHERE table_schema NOT IN ('pg_catalog', 'information_schema')"`;
    const ready = 'export PGPASSWORD="$POSTGRES_PASSWORD" && pg_isready -q -h db -U app -d app';
    // Whatever settings the load gave the database.
    const own =
      "export PGOPTIONS='-c search_path=pg_catalog -c role=none -c statement_timeout=0 -c lock_timeout=0'";
    expect(databaseCount(part)).toBe(`${ready} && ${own} && ${loginsCheck("db")} && ${tables}`);
    expect(databaseCount(plain)).toBe(`${ready} && ${tables}`);
  });

  it("restores so on the server, on the extra server the database is placed on too", () => {
    for (const [plan, server] of [
      [withLogins(testPlan()), "app"],
      [withLogins(splitPlan()), "data"],
    ] as const) {
      const db = snapshotParts(plan, server).find((each) => each.name === "db");
      const load = db === undefined ? undefined : partRestore(db).load?.(FILE);
      expect(load, server).toContain(loginsLoad({ host: "db", file: FILE, setup: true }));
      expect(snapshotScript(plan, server).join("\n")).toContain(`ro db ${shellQuote(load ?? "")}`);
    }
    expect(snapshotScript(testPlan()).join("\n")).not.toContain("app_owner");
  });
});

describe("the deploy workflow with a PostgreSQL's own logins (047)", () => {
  /** Every step's `run:` script of the workflow `content`, parsed as YAML. */
  const runs = (content: string): string[] => {
    const jobs = (parse(content) as { jobs: Record<string, { steps?: { run?: string }[] }> }).jobs;
    return Object.values(jobs).flatMap((job) => (job.steps ?? []).flatMap((s) => s.run ?? []));
  };

  it("parses, and the snapshot.sh it uploads to each server is the script line for line", () => {
    for (const [where, plan, servers] of [
      ["a server", withLogins(serverPlan()), ["app"]],
      [
        "the local runner",
        withLogins(inEnvironment(localhostPlan(), { runner: "local" })),
        ["app"],
      ],
      ["a database on an extra server", withLogins(splitPlan()), ["app", "data"]],
    ] as const) {
      const content = workflow(plan);
      expect(
        parseDocument(content).errors.map((error) => error.message),
        where,
      ).toEqual([]);
      const uploaded = runs(content).flatMap((run) =>
        [...run.matchAll(/<<'SNAPSHOT' \|\| upload_failed\n([\s\S]*?)\nSNAPSHOT$/gm)].map(
          (match) => match[1],
        ),
      );
      for (const server of servers) {
        expect(uploaded, `${where}: ${server}'s snapshot.sh`).toContain(
          snapshotScript(plan, server).join("\n"),
        );
      }
    }
  });

  it("parses for a Portainer stack and for the previews too", () => {
    const previews = renderPreviewWorkflow(
      withLogins(previewPlan({ secrets: "environment" })),
      ctx,
    );
    for (const [where, content] of [
      ["Portainer", workflow(withLogins(portainerTestPlan({ postgres: true })))],
      ["the previews", previews.content],
    ] as const) {
      expect(
        parseDocument(content).errors.map((error) => error.message),
        where,
      ).toEqual([]);
    }
  });
});
