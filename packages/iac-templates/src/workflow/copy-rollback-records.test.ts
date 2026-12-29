// biome-ignore-all lint/suspicious/noTemplateCurlyInString: shell scripts and GitHub Actions syntax, not JS templates.
/**
 * Feature 115 (T11501, D3 & D4): what a deploy leaves on every kept copy server, the settings hash
 * recorded in `.release` / `.release.previous` (never printed), the kept `.controllers/start.sh`
 * on copies, controller rollback mode in `copyServerSwitchCommands`, and single-server byte
 * identity (SC-11504).
 */
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sha256Hex } from "@opscrew/core";
import { fakeSecret } from "@opscrew/core/testing";
import { type DeployPlan, DeployPlanSchema } from "@opscrew/plan-schema";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parse } from "yaml";
import { testContext, testPlan, testServices } from "../__fixtures__/plans";
import { KEPT_START_SCRIPT, PREVIOUS_RELEASE_RECORD, RELEASE_RECORD } from "../index";
import { renderCompose, renderEdgeSite, renderRuntimeFiles } from "../runtime";
import { runtimeDir } from "../runtime-dir";
import { workflowWithScripts } from "./__fixtures__/deploy-scripts";
import { splitPlan } from "./__fixtures__/plans";
import { COMPOSE_PROLOGUE, fakeBin, runSh, shWorks, write } from "./__fixtures__/sh";
import {
  copyServerRollbackCommands,
  copyServerSwitchCommands,
  START_OUTCOME,
  START_SWITCHED,
  switchCommands,
} from "./switch";

const HEX_A = "a".repeat(64);
const HEX_B = "b".repeat(64);
const HEX_C = "c".repeat(64);
const IMAGE_A = `ghcr.io/acme/shop@sha256:${HEX_A}`;
const IMAGE_B = `ghcr.io/acme/shop@sha256:${HEX_B}`;
const IMAGE_C = `ghcr.io/acme/shop@sha256:${HEX_C}`;

const SINGLE_PLAN: DeployPlan = DeployPlanSchema.parse({
  ...testPlan({ domain: "shop.example.com" }),
  services: testServices({ postgres: true }),
  deploy: { snapshots: false },
});

function multiCopyPlan(options: { providerLb?: boolean } = {}): DeployPlan {
  const base = splitPlan();
  const baseTarget = base.servers?.[0]?.target;
  if (baseTarget === undefined) throw new Error("expected base server target");
  const wgKey = base.network?.members[0]?.publicKey ?? Buffer.alloc(32, 1).toString("base64");
  return DeployPlanSchema.parse({
    ...base,
    servers: [
      ...(base.servers ?? []),
      { name: "web-2", target: baseTarget },
      { name: "worker-1", target: baseTarget },
    ],
    network: {
      ...base.network,
      range: base.network?.range ?? "10.200.4.0/24",
      members: [
        ...(base.network?.members ?? []),
        { name: "web-2", address: "10.200.4.4", port: 51822, publicKey: wgKey },
        { name: "worker-1", address: "10.200.4.5", port: 51823, publicKey: wgKey },
      ],
    },
    app: { ...base.app, servers: ["web-2"] },
    processes: {
      ...base.processes,
      workers: [
        {
          name: "mailer",
          command: "node mailer.js",
          source: "user",
          enabled: true,
          count: 1,
          memoryMb: 256,
          servers: ["worker-1"],
        },
      ],
    },
    ...(options.providerLb
      ? {
          scaling: {
            loadBalancer: { kind: "provider", size: "lb11" },
            crashLoopRollback: { app: base.app.name, environment: "prod" },
          },
          security: { httpAllowedFrom: "any" },
        }
      : {}),
  });
}

const FAKE_DOCKER = [
  "#!/bin/sh",
  'echo "docker $*" >> "$WORK/docker.log"',
  ...COMPOSE_PROLOGUE,
  'case "$1 $2" in',
  '  "network inspect") test -f "$WORK/network-$3" ;;',
  '  "network create") touch "$WORK/network-$3" ;;',
  '  "image inspect")',
  '    if [ -n "${LOCAL_IMAGES:-}" ]; then',
  '      case " $LOCAL_IMAGES " in *" $3 "*) echo "sha256:img-${3##*@sha256:}"; exit 0 ;; *) exit 1 ;; esac',
  "    fi",
  '    echo "sha256:img-${3##*@sha256:}" ;;',
  '  "images --no-trunc") exit 0 ;;',
  '  "compose port") if [ "$3" = "cache" ]; then echo "10.200.4.1:6379"; else echo "10.200.4.4:18090"; fi ;;',
  '  "compose ps")',
  '    if [ "$last" = "mailer" ] || [ "$last" = "app" ]; then',
  '      grep " $project-$last-" "$state" 2>/dev/null | cut -d " " -f 1 || true',
  "    else",
  '      cut -d " " -f 1 "$state" 2>/dev/null || true',
  "    fi ;;",
  '  "ps -aq")',
  '    cut -d " " -f 1 "$WORK"/containers-* 2>/dev/null || true ;;',
  '  "compose up")',
  '    if [ "$project" = opscrew-edge ]; then exit 0; fi',
  '    if [ "$last" = app ] || [ "$last" = mailer ]; then',
  '      n=$(( $(cat "$WORK/next" 2>/dev/null || echo 0) + 1 ))',
  '      echo "$n" > "$WORK/next"',
  '      echo "c$n $project-$last-$n" >> "$state"',
  "    fi ;;",
  '  "compose exec")',
  '    if [ "$5 $6" = "kamal-proxy list" ]; then echo "shop running"; exit 0; fi',
  '    if [ "$5 $6" = "kamal-proxy deploy" ]; then',
  '      if [ -n "${UNHEALTHY:-}" ]; then exit 1; fi',
  '      mkdir -p "$WORK/routes"',
  '      echo "$APP_IMAGE" > "$WORK/routes/$7"',
  "    fi ;;",
  '  "inspect --format")',
  '    case "$3" in',
  `      *'{{.Name}}'*) cat "$WORK"/containers-* 2>/dev/null | awk -v id="$last" '$1 == id { print "/" $2 }' ;;`,
  '      *"{{.State.Status}}:{{.RestartCount}}"*) echo "running:0" ;;',
  '      *"{{.RestartCount}}"*) echo "0" ;;',
  '      *"{{.State.Running}} {{.State.Status}}"*) echo "true running 0" ;;',
  '      *".State.Running"*) echo "true" ;;',
  '      *".State.Status"*) echo "running" ;;',
  "      *) echo running ;;",
  "    esac ;;",
  '  "stop "*) ;;',
  '  "rm "*) for f in "$WORK"/containers-*; do [ -f "$f" ] || continue; grep -v "^$last " "$f" > "$f.tmp" || true; mv "$f.tmp" "$f"; done ;;',
  "esac",
].join("\n");

const FAKE_FLOCK = [
  "#!/bin/sh",
  'echo "flock $*" >> "$WORK/flock.log"',
  'if [ -n "${FLOCK_FAIL:-}" ]; then exit 99; fi',
].join("\n");

const FAKE_CURL = ["#!/bin/sh", "exit 0"].join("\n");
const FAKE_SLEEP = ["#!/bin/sh", "exit 0"].join("\n");

/** Computes the canonical D4 settings hash matching the POSIX shell helper in switch.ts. */
function expectedSettingsHash(files: Record<string, string>): string {
  const names = ["app.env", "release.db.env", "worker.db.env"];
  const lines: string[] = [];
  for (const name of names) {
    if (files[name] !== undefined) {
      lines.push(`${name}:${sha256Hex(files[name])}`);
    }
  }
  return sha256Hex(`${lines.join("\n")}\n`);
}

let work = "";
const appsDir = () => `${work}/srv/apps`;
const edgeDir = () => `${work}/srv/edge`;
const appPath = (plan: DeployPlan, rel = "") =>
  `${appsDir()}/${plan.app.name}${rel ? `/${rel}` : ""}`;
const read = (file: string) => (existsSync(file) ? readFileSync(file, "utf8") : undefined);

function seedApp(plan: DeployPlan, envFiles: Record<string, string> = {}): void {
  const ctx = testContext();
  const files = [renderCompose(plan), ...renderRuntimeFiles(plan), ...renderEdgeSite(plan, ctx)];
  const dir = runtimeDir(plan);
  for (const file of files) {
    write(`${appsDir()}/${plan.app.name}/${file.path.slice(dir.length + 1)}`, file.content);
  }
  for (const [name, content] of Object.entries(envFiles)) {
    write(appPath(plan, name), content);
  }
}

describe("Feature 115 T11501: workflow copy deploy records and settingsHash (D3, D4, SC-11504)", () => {
  it("keeps single-server switchCommands free of settingsHash (SC-11504)", () => {
    const singleScript = switchCommands(SINGLE_PLAN, []).join("\n");
    expect(singleScript).not.toContain("settingsHash");

    const multi = multiCopyPlan();
    const multiAppScript = switchCommands(multi, []).join("\n");
    expect(multiAppScript).toContain("settingsHash");
    expect(copyServerSwitchCommands(multi, "web-2").join("\n")).toContain("settingsHash");
    expect(copyServerSwitchCommands(multi, "worker-1").join("\n")).toContain("settingsHash");
  });

  it("saves executable .controllers/start.sh on every web and worker copy in copySwitchSteps (D3)", () => {
    const plan = multiCopyPlan();
    const steps = parse(workflowWithScripts(plan, testContext()).content).jobs.deploy
      .steps as Array<{ id?: string; name?: string; run?: string }>;
    for (const copy of ["web-2", "worker-1"]) {
      const step = steps.find((s) => s.name === `Deploy to copy server ${copy}`);
      expect(step, `missing deploy step for ${copy}`).toBeDefined();
      const run = step?.run ?? "";
      expect(run).toContain("opscrew-copy-start.sh");
      expect(run).toContain(KEPT_START_SCRIPT);
      expect(run).toContain("chmod 700");
      expect(run).toContain(`could not save the kept start script (${KEPT_START_SCRIPT})`);
    }
  });

  describe.skipIf(!shWorks())("real POSIX sh execution on copy servers and main server", () => {
    beforeEach(() => {
      work = mkdtempSync(join(tmpdir(), "opscrew-copy-rb-")).replaceAll("\\", "/");
      fakeBin(work, { docker: FAKE_DOCKER, flock: FAKE_FLOCK, curl: FAKE_CURL, sleep: FAKE_SLEEP });
    });
    afterEach(() => rmSync(work, { recursive: true, force: true }));

    it("leaves .release, .release.previous, .env.previous, and settingsHash on a web copy (active and inactive) without printing the hash", () => {
      const plan = multiCopyPlan();
      const secretVal = fakeSecret("github-pat");
      const envV1 = `APP_SECRET=${secretVal}\nDATABASE_URL=postgres://u:p@10.200.0.2/app\n`;
      const envV2 = `APP_SECRET=${secretVal}-rotated\nDATABASE_URL=postgres://u:p@10.200.0.2/app\n`;
      seedApp(plan, { "app.env": envV1 });

      // First deploy on web-2: writes .release with settingsHash, never prints the hash or secret.
      const first = runSh(copyServerSwitchCommands(plan, "web-2"), [IMAGE_A, "deploy"], {
        WORK: work,
        OPSCREW_APPS_DIR: appsDir(),
        OPSCREW_EDGE_DIR: edgeDir(),
      });
      expect(first.status, first.output).toBe(0);
      const hashV1 = expectedSettingsHash({ "app.env": envV1 });
      const rel1Raw = read(appPath(plan, RELEASE_RECORD));
      expect(rel1Raw).toBeDefined();
      const rel1 = JSON.parse(rel1Raw ?? "{}") as Record<string, unknown>;
      expect(rel1).toEqual({
        digest: IMAGE_A,
        finishedAt: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/),
        finishedAtMs: expect.any(Number),
        outcome: "finished",
        releaseCommandRan: false,
        migrationRecord: null,
        settingsHash: hashV1,
      });
      expect(first.output).not.toContain(hashV1);
      expect(first.output).not.toContain(secretVal);
      expect(existsSync(appPath(plan, PREVIOUS_RELEASE_RECORD))).toBe(false);

      // Second deploy with same settings: rotates .release -> .release.previous with matching settingsHash.
      const second = runSh(copyServerSwitchCommands(plan, "web-2"), [IMAGE_B, "deploy"], {
        WORK: work,
        OPSCREW_APPS_DIR: appsDir(),
        OPSCREW_EDGE_DIR: edgeDir(),
      });
      expect(second.status, second.output).toBe(0);
      expect(read(appPath(plan, ".env"))).toBe(`APP_IMAGE=${IMAGE_B}\n`);
      expect(read(appPath(plan, ".env.previous"))).toBe(`APP_IMAGE=${IMAGE_A}\n`);
      const prev2 = JSON.parse(read(appPath(plan, PREVIOUS_RELEASE_RECORD)) ?? "{}") as Record<
        string,
        unknown
      >;
      const rel2 = JSON.parse(read(appPath(plan, RELEASE_RECORD)) ?? "{}") as Record<
        string,
        unknown
      >;
      expect(prev2.digest).toBe(IMAGE_A);
      expect(prev2.settingsHash).toBe(hashV1);
      expect(rel2.digest).toBe(IMAGE_B);
      expect(rel2.settingsHash).toBe(hashV1);

      // Third deploy in inactive mode with changed app.env: updates .release with new settingsHash.
      write(appPath(plan, "app.env"), envV2);
      const third = runSh(copyServerSwitchCommands(plan, "web-2"), [IMAGE_C, "inactive"], {
        WORK: work,
        OPSCREW_APPS_DIR: appsDir(),
        OPSCREW_EDGE_DIR: edgeDir(),
      });
      expect(third.status, third.output).toBe(0);
      const hashV2 = expectedSettingsHash({ "app.env": envV2 });
      expect(hashV2).not.toBe(hashV1);
      const rel3 = JSON.parse(read(appPath(plan, RELEASE_RECORD)) ?? "{}") as Record<
        string,
        unknown
      >;
      const prev3 = JSON.parse(read(appPath(plan, PREVIOUS_RELEASE_RECORD)) ?? "{}") as Record<
        string,
        unknown
      >;
      expect(rel3.digest).toBe(IMAGE_C);
      expect(rel3.settingsHash).toBe(hashV2);
      expect(prev3.digest).toBe(IMAGE_B);
      expect(prev3.settingsHash).toBe(hashV1);
      expect(third.output).not.toContain(hashV2);

      // Workflow rollback restores .release.previous back to .release.
      write(appPath(plan, START_SWITCHED), "inactive\n");
      const back = runSh(copyServerRollbackCommands(plan, "web-2"), [IMAGE_C], {
        WORK: work,
        OPSCREW_APPS_DIR: appsDir(),
        OPSCREW_EDGE_DIR: edgeDir(),
      });
      expect(back.status, back.output).toBe(0);
      expect(back.stdout.trim()).toBe("restored");
      expect(JSON.parse(read(appPath(plan, RELEASE_RECORD)) ?? "{}").digest).toBe(IMAGE_B);
    });

    it("writes .release with settingsHash on worker-only copies and supports OPSCREW_CONTROLLER_ROLLBACK=1 without flock deadlock", () => {
      const plan = multiCopyPlan();
      const envV1 = "APP_SECRET=worker-secret-1\n";
      seedApp(plan, { "app.env": envV1 });

      const w1 = runSh(copyServerSwitchCommands(plan, "worker-1"), [IMAGE_A], {
        WORK: work,
        OPSCREW_APPS_DIR: appsDir(),
        OPSCREW_EDGE_DIR: edgeDir(),
      });
      expect(w1.status, w1.output).toBe(0);
      const w2 = runSh(copyServerSwitchCommands(plan, "worker-1"), [IMAGE_B], {
        WORK: work,
        OPSCREW_APPS_DIR: appsDir(),
        OPSCREW_EDGE_DIR: edgeDir(),
      });
      expect(w2.status, w2.output).toBe(0);
      expect(read(appPath(plan, ".env"))).toBe(`APP_IMAGE=${IMAGE_B}\n`);
      expect(read(appPath(plan, ".env.previous"))).toBe(`APP_IMAGE=${IMAGE_A}\n`);
      const relB = JSON.parse(read(appPath(plan, RELEASE_RECORD)) ?? "{}") as Record<
        string,
        unknown
      >;
      expect(relB.digest).toBe(IMAGE_B);
      expect(relB.settingsHash).toBe(expectedSettingsHash({ "app.env": envV1 }));

      // Controller rollback: FLOCK_FAIL=1 proves flock 7 is skipped when OPSCREW_CONTROLLER_ROLLBACK=1
      // and $2=rollback (copy-control already holds .start.lock on fd 9).
      rmSync(`${work}/flock.log`, { force: true });
      const rb = runSh(copyServerSwitchCommands(plan, "worker-1"), [IMAGE_A, "rollback"], {
        WORK: work,
        OPSCREW_APPS_DIR: appsDir(),
        OPSCREW_EDGE_DIR: edgeDir(),
        OPSCREW_CONTROLLER_ROLLBACK: "1",
        FLOCK_FAIL: "1",
        LOCAL_IMAGES: IMAGE_A,
      });
      expect(rb.status, rb.output).toBe(0);
      expect(read(`${work}/flock.log`) ?? "").toBe("");
      expect(read(appPath(plan, ".env"))).toBe(`APP_IMAGE=${IMAGE_A}\n`);
      // .env.previous stays IMAGE_A (never overwritten with crashing IMAGE_B).
      expect(read(appPath(plan, ".env.previous"))).toBe(`APP_IMAGE=${IMAGE_A}\n`);
      expect(read(appPath(plan, START_OUTCOME))?.trim()).toBe("finished");
      expect(JSON.parse(read(appPath(plan, RELEASE_RECORD)) ?? "{}").digest).toBe(IMAGE_A);
    });

    it("saves executable .controllers/start.sh on a copy via the workflow copy step", () => {
      const plan = multiCopyPlan();
      const envV1 = "APP_SECRET=copy-secret\n";
      seedApp(plan, { "app.env": envV1 });
      const steps = parse(workflowWithScripts(plan, testContext()).content).jobs.deploy
        .steps as Array<{ name?: string; run?: string }>;
      const stepRun = steps.find((s) => s.name === "Deploy to copy server web-2")?.run ?? "";

      const runnerTemp = `${work}/runner-temp`;
      mkdirSync(runnerTemp, { recursive: true });
      const sshHarness = [
        'export PATH="$(cd "$WORK/bin" && pwd):$PATH"',
        "ssh() {",
        '  while [[ "$1" != deploy@* ]]; do shift; done',
        "  shift",
        '  if [[ "$1" == sh && "$2" == -s ]]; then',
        "    shift 3",
        '    local script; script="$(cat)"',
        '    printf "%s\\n" "${script//\\/srv\\//$WORK/srv/}" | OPSCREW_APPS_DIR="$WORK/srv/apps" OPSCREW_EDGE_DIR="$WORK/srv/edge" sh -s -- "$@"',
        "  else",
        '    sh -c "${*//\\/srv\\//$WORK/srv/}"',
        "  fi",
        "}",
      ].join("\n");
      const stepFile = `${work}/copy-step.sh`;
      writeFileSync(stepFile, `${sshHarness}\n${stepRun}\n`);

      const res = spawnSync("bash", [stepFile], {
        env: {
          ...process.env,
          WORK: work,
          HOST: "10.200.4.1",
          COPY_HOST: "10.200.4.4",
          IMAGE: IMAGE_A,
          COPY_ACTIVE_SET: "",
          COPY_ACTIVE_LIST: "",
          RUNNER_TEMP: runnerTemp,
        },
        encoding: "utf8",
      });
      expect(res.status, `${res.stdout}${res.stderr}`).toBe(0);
      const keptPath = appPath(plan, KEPT_START_SCRIPT);
      expect(existsSync(keptPath)).toBe(true);
      expect(read(keptPath)?.startsWith("#!/bin/sh\n")).toBe(true);
      if (process.platform !== "win32") {
        expect(statSync(keptPath).mode & 0o777).toBe(0o700);
      }
      // Make sure the saved script actually runs in rollback mode without errors.
      write(appPath(plan, ".env"), `APP_IMAGE=${IMAGE_B}\n`);
      write(appPath(plan, ".env.previous"), `APP_IMAGE=${IMAGE_A}\n`);
      chmodSync(keptPath, 0o700);
      const rb = spawnSync(
        "sh",
        [
          "-c",
          'PATH="$(cd "$WORK/bin" && pwd):$PATH"; export PATH; exec "$1" "$2" rollback',
          "sh",
          keptPath,
          IMAGE_A,
        ],
        {
          env: {
            ...process.env,
            WORK: work,
            OPSCREW_APPS_DIR: appsDir(),
            OPSCREW_EDGE_DIR: edgeDir(),
            OPSCREW_CONTROLLER_ROLLBACK: "1",
            FLOCK_FAIL: "1",
            LOCAL_IMAGES: IMAGE_A,
          },
          encoding: "utf8",
        },
      );
      expect(rb.status, `${rb.stdout}${rb.stderr}`).toBe(0);
      expect(read(appPath(plan, ".env"))).toBe(`APP_IMAGE=${IMAGE_A}\n`);
    });

    it("records settingsHash in .release on server app for multi-server plans (and omits it on single-server plans)", () => {
      const envV1 = "APP_SECRET=main-secret\n";
      const multi = multiCopyPlan();
      seedApp(multi, { "app.env": envV1 });
      const multiRes = runSh(switchCommands(multi, []), [IMAGE_A], {
        WORK: work,
        OPSCREW_APPS_DIR: appsDir(),
        OPSCREW_EDGE_DIR: edgeDir(),
      });
      expect(multiRes.status, multiRes.output).toBe(0);
      const multiRel = JSON.parse(read(appPath(multi, RELEASE_RECORD)) ?? "{}") as Record<
        string,
        unknown
      >;
      expect(multiRel.settingsHash).toBe(expectedSettingsHash({ "app.env": envV1 }));
      expect(multiRes.output).not.toContain(multiRel.settingsHash as string);

      // Single-server app: no settingsHash key at all (SC-11504).
      rmSync(appPath(SINGLE_PLAN), { recursive: true, force: true });
      seedApp(SINGLE_PLAN, { "app.env": envV1 });
      const singleRes = runSh(switchCommands(SINGLE_PLAN, []), [IMAGE_A], {
        WORK: work,
        OPSCREW_APPS_DIR: appsDir(),
        OPSCREW_EDGE_DIR: edgeDir(),
      });
      expect(singleRes.status, singleRes.output).toBe(0);
      const singleRel = JSON.parse(read(appPath(SINGLE_PLAN, RELEASE_RECORD)) ?? "{}") as Record<
        string,
        unknown
      >;
      expect("settingsHash" in singleRel).toBe(false);
    });
  });
});
