// biome-ignore-all lint/suspicious/noTemplateCurlyInString: these strings are shell syntax, not JavaScript templates.
import { spawnSync } from "node:child_process";
import {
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
import { parse, parseAllDocuments } from "yaml";
import { testContext, testPlan, testServices } from "../__fixtures__/plans";
import {
  CONTROLLER_PAUSED_FILE,
  CONTROLLERS_DIR,
  KEPT_START_SCRIPT,
  PREVIOUS_RELEASE_RECORD,
  RELEASE_RECORD,
  renderAzurePipeline,
  renderBitbucketPipeline,
  renderGitLabPipeline,
} from "../index";
import { type RuntimeContext, renderCompose, renderEdgeSite, renderRuntimeFiles } from "../runtime";
import { runtimeDir } from "../runtime-dir";
import { workflowWithScripts } from "./__fixtures__/deploy-scripts";
import { inEnvironment, ofApp, splitPlan, withPlan } from "./__fixtures__/plans";
import { COMPOSE_PROLOGUE, fakeBin, runSh, shWorks, write } from "./__fixtures__/sh";
import { type EdgeFiles, rollbackCommands, START_OUTCOME, switchCommands } from "./switch";

const HEX_A = "a".repeat(64);
const HEX_B = "b".repeat(64);
const HEX_C = "c".repeat(64);
const IMAGE_A = `ghcr.io/acme/shop@sha256:${HEX_A}`;
const IMAGE_B = `ghcr.io/acme/shop@sha256:${HEX_B}`;
const IMAGE_C = `ghcr.io/acme/shop@sha256:${HEX_C}`;

const BASE_PLAN: DeployPlan = DeployPlanSchema.parse({
  ...testPlan({ domain: "shop.example.com" }),
  services: testServices({ postgres: true }),
  deploy: { snapshots: false },
});

const MIGRATION_PLAN: DeployPlan = DeployPlanSchema.parse({
  ...BASE_PLAN,
  app: {
    ...BASE_PLAN.app,
    releaseCommand: "alembic upgrade head",
    migrations: {
      tool: "alembic",
      status: "alembic current",
      down: "alembic downgrade {version}",
    },
  },
});

const CANARY_PLAN: DeployPlan = DeployPlanSchema.parse({
  ...BASE_PLAN,
  scaling: { canary: { enabled: true } },
});

const FAKE_DOCKER = [
  "#!/bin/sh",
  'echo "docker $*" >> "$WORK/docker.log"',
  ...COMPOSE_PROLOGUE,
  'case "$1 $2" in',
  '  "login ghcr.io") cat > /dev/null ;;',
  '  "logout ghcr.io") ;;',
  '  "network inspect") test -f "$WORK/network-$3" ;;',
  '  "network create") touch "$WORK/network-$3" ;;',
  '  "image inspect")',
  '    if [ -n "${LOCAL_IMAGES:-}" ]; then',
  '      case " $LOCAL_IMAGES " in *" $3 "*) exit 0 ;; *) exit 1 ;; esac',
  "    fi",
  "    exit 1 ;;",
  '  "compose pull")',
  '    if [ -n "${PULL_FAIL:-}" ]; then echo "unauthorized" >&2; exit 1; fi ;;',
  '  "compose ps") cut -d " " -f 1 "$state" ;;',
  '  "compose up")',
  '    if [ "$project" = opscrew-edge ]; then exit 0; fi',
  '    if [ "$last" = app ]; then',
  '      n=$(( $(cat "$WORK/next" 2> /dev/null || echo 0) + 1 ))',
  '      echo "$n" > "$WORK/next"',
  '      echo "c$n $project-app-$n" >> "$state"',
  "    fi ;;",
  '  "compose run")',
  "    cat > /dev/null",
  '    if [ -n "${RELEASE_FORBID:-}" ]; then echo "release must not run" >&2; exit 1; fi',
  '    case " $* " in',
  '      *"alembic current"*) echo "${ALEMBIC_HEAD:-rev001 (head)}" ;;',
  '      *) echo "release ran" >> "$WORK/release-runs.log" ;;',
  "    esac ;;",
  '  "compose exec")',
  '    if [ "$5 $6" = "kamal-proxy deploy" ]; then',
  '      if [ -n "${UNHEALTHY:-}" ]; then exit 1; fi',
  '      target=""; prev=""',
  '      for arg in "$@"; do',
  '        if [ "$prev" = --target ]; then target="$arg"; fi',
  '        prev="$arg"',
  "      done",
  '      mkdir -p "$WORK/routes"',
  '      echo "$target $APP_IMAGE" > "$WORK/routes/$7"',
  "    fi ;;",
  `  "inspect --format") cat "$WORK"/containers-* | awk -v id="$last" '$1 == id { print "/" $2 }' ;;`,
  '  "logs --timestamps") echo "secret-app-log-line" ;;',
  '  "rm "*) for f in "$WORK"/containers-*; do grep -v "^$last " "$f" > "$f.tmp" || true; mv "$f.tmp" "$f"; done ;;',
  "esac",
].join("\n");

const FAKE_FLOCK = ["#!/bin/sh", 'echo "flock $*" >> "$WORK/flock.log"'].join("\n");

let work = "";
const appsDir = () => `${work}/srv/apps`;
const edgeDir = () => `${work}/srv/edge`;
const appPath = (plan: DeployPlan, rel = "") =>
  `${appsDir()}/${plan.app.name}${rel ? `/${rel}` : ""}`;
const read = (file: string) => (existsSync(file) ? readFileSync(file, "utf8") : undefined);

function seedApp(plan: DeployPlan, extraCtx: Partial<RuntimeContext> = {}): void {
  const ctx: RuntimeContext = { ...testContext(), ...extraCtx };
  const files = [renderCompose(plan), ...renderRuntimeFiles(plan), ...renderEdgeSite(plan, ctx)];
  const dir = runtimeDir(plan);
  for (const file of files) {
    write(`${appsDir()}/${plan.app.name}/${file.path.slice(dir.length + 1)}`, file.content);
  }
}

function runSwitch(
  plan: DeployPlan,
  args: readonly string[],
  env: Record<string, string> = {},
  edgeFiles?: EdgeFiles,
) {
  return runSh(switchCommands(plan, [], edgeFiles), args, {
    WORK: work,
    OPSCREW_APPS_DIR: appsDir(),
    OPSCREW_EDGE_DIR: edgeDir(),
    ...env,
  });
}

describe("ADR 0042 Follow-up PR 2: constants and pipeline rendering", () => {
  it("exports controller and release record constants from the package root", () => {
    expect(RELEASE_RECORD).toBe(".release");
    expect(PREVIOUS_RELEASE_RECORD).toBe(".release.previous");
    expect(CONTROLLERS_DIR).toBe(".controllers");
    expect(KEPT_START_SCRIPT).toBe(".controllers/start.sh");
    expect(CONTROLLER_PAUSED_FILE).toBe(".controllers/paused");
  });

  it("omits controller pause refusal and release records from preview scripts", () => {
    const previewScript = switchCommands(BASE_PLAN, [], undefined, { preview: true }).join("\n");
    expect(previewScript).not.toContain(CONTROLLER_PAUSED_FILE);
    expect(previewScript).not.toContain(RELEASE_RECORD);
  });

  it("saves the kept start script on GitLab CI, Azure Pipelines and Bitbucket Pipelines", () => {
    const ctx = testContext();
    const gitlab = renderGitLabPipeline(
      DeployPlanSchema.parse({
        ...BASE_PLAN,
        cicd: { ...BASE_PLAN.cicd, provider: "gitlab-ci", registry: "gitlab-registry" },
      }),
      ctx,
    ).content;
    const azure = renderAzurePipeline(
      DeployPlanSchema.parse({
        ...BASE_PLAN,
        cicd: {
          ...BASE_PLAN.cicd,
          provider: "azure-pipelines",
          registry: "ghcr",
          registryHost: "ghcr.io/acme",
        },
      }),
      ctx,
    ).content;
    const bitbucket = renderBitbucketPipeline(
      DeployPlanSchema.parse({
        ...BASE_PLAN,
        cicd: {
          ...BASE_PLAN.cicd,
          provider: "bitbucket-pipelines",
          registry: "ghcr",
          registryHost: "ghcr.io/acme",
        },
      }),
      ctx,
    ).content;
    for (const content of [gitlab, azure, bitbucket]) {
      expect(content).toContain(".controllers/start.sh");
      expect(content).toContain("chmod 700");
      expect(content).toContain(".controllers/paused");
      expect(content).toContain(".release.previous");
      expect(content).toContain("Warning: The deploy succeeded, but OpsCrew could not save");
    }

    // Early pause probe runs BEFORE registry login, upload, env writes and savePrevious in deploy jobs,
    // and is omitted from rollback jobs.
    const gitlabDoc = parseAllDocuments(gitlab).at(-1)?.toJSON() as Record<
      string,
      { script?: string[] }
    >;
    const gitlabDeploy = (gitlabDoc.deploy?.script ?? []).join("\n");
    const gitlabRollback = (gitlabDoc.rollback?.script ?? []).join("\n");
    expect(gitlabDeploy.indexOf(".controllers/paused")).toBeGreaterThan(-1);
    expect(gitlabDeploy.indexOf(".controllers/paused")).toBeLessThan(
      gitlabDeploy.indexOf("docker login"),
    );
    expect(gitlabDeploy.indexOf(".controllers/paused")).toBeLessThan(gitlabDeploy.indexOf("scp "));
    expect(gitlabDeploy.indexOf(".controllers/paused")).toBeLessThan(
      gitlabDeploy.indexOf("app.env"),
    );
    expect(gitlabRollback.slice(0, gitlabRollback.indexOf("OPSCREW_SWITCH_EOF"))).not.toContain(
      "echo paused; dd if=",
    );
  });

  it("checks .controllers/paused before mutations and writes waiting/moved outputs before non-fatal saveStart", () => {
    const singleSteps = parse(workflowWithScripts(BASE_PLAN, testContext()).content).jobs.deploy
      .steps as Array<{ id?: string; name?: string; env?: Record<string, string>; run?: string }>;
    const upload = singleSteps.find((s) => s.name === "Upload runtime files and environment");
    expect(upload?.env?.MODE).toBeDefined();
    const uploadRun = upload?.run ?? "";
    expect(uploadRun.indexOf(".controllers/paused")).toBeGreaterThan(-1);
    expect(uploadRun.indexOf(".controllers/paused")).toBeLessThan(uploadRun.indexOf("mkdir -p"));
    expect(uploadRun.indexOf(".controllers/paused")).toBeLessThan(uploadRun.indexOf("scp -r"));
    expect(uploadRun.indexOf(".controllers/paused")).toBeLessThan(uploadRun.indexOf("app.env"));

    const startRun = singleSteps.find((s) => s.id === "start")?.run ?? "";
    expect(startRun.indexOf('echo "waiting=true"')).toBeLessThan(
      startRun.indexOf(".controllers/start.sh"),
    );
    expect(startRun.indexOf('echo "moved=true"')).toBeLessThan(
      startRun.indexOf(".controllers/start.sh"),
    );
    expect(startRun).toContain("::warning::The deploy succeeded, but OpsCrew could not save");

    // Multi-server: early pause check runs in `outgoing`, before extra-server steps and upload.
    const multiPlan = splitPlan();
    const multiSteps = parse(workflowWithScripts(multiPlan, testContext()).content).jobs.deploy
      .steps as Array<{ id?: string; name?: string; env?: Record<string, string>; run?: string }>;
    const outgoingIdx = multiSteps.findIndex((s) => s.id === "outgoing");
    const extraIdx = multiSteps.findIndex((s) =>
      s.name?.startsWith("Update the services on the server"),
    );
    expect(outgoingIdx).toBeGreaterThan(-1);
    expect(extraIdx).toBeGreaterThan(outgoingIdx);
    expect(multiSteps[outgoingIdx]?.env?.MODE).toBeDefined();
    expect(multiSteps[outgoingIdx]?.run).toContain(".controllers/paused");
    const multiUpload = multiSteps.find((s) => s.name === "Upload runtime files and environment");
    expect(multiUpload?.run).not.toContain(".controllers/paused");
  });

  it("saves the kept start script in localDeploy workflows (server runner)", () => {
    const serverRunner = inEnvironment(BASE_PLAN, {
      name: "staging",
      deploySource: { from: "main" },
      runner: "server",
    });
    const content = workflowWithScripts(serverRunner, testContext()).content;
    expect(content).toContain('"$dir"/.controllers/start.sh');
    expect(content).toContain("chmod 700");
    expect(content.indexOf(".controllers/paused")).toBeLessThan(content.indexOf('mkdir -p "$dir"'));
  });
});

describe.skipIf(!shWorks())(
  "ADR 0042 Follow-up PR 2: deploy records, kept start.sh, and controller pause",
  { timeout: 180_000 },
  () => {
    beforeEach(() => {
      work = mkdtempSync(join(tmpdir(), "opscrew-rel-")).replaceAll("\\", "/");
      fakeBin(work, { docker: FAKE_DOCKER, flock: FAKE_FLOCK });
    });
    afterEach(() => rmSync(work, { recursive: true, force: true }));

    it("writes .release and .release.previous atomically with digest, timestamp, outcome, releaseCommandRan and migrationRecord", () => {
      seedApp(BASE_PLAN);
      const first = runSwitch(BASE_PLAN, [IMAGE_A]);
      expect(first.status, first.output).toBe(0);

      const rel1Raw = read(appPath(BASE_PLAN, RELEASE_RECORD));
      expect(rel1Raw).toBeDefined();
      expect(existsSync(appPath(BASE_PLAN, `${RELEASE_RECORD}.new`))).toBe(false);
      expect(existsSync(appPath(BASE_PLAN, PREVIOUS_RELEASE_RECORD))).toBe(false);

      const rel1 = JSON.parse(rel1Raw ?? "{}") as Record<string, unknown>;
      expect(rel1).toEqual({
        digest: IMAGE_A,
        finishedAt: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/),
        finishedAtMs: expect.any(Number),
        outcome: "finished",
        releaseCommandRan: false,
        migrationRecord: null,
      });
      expect(rel1.finishedAtMs).toBe(Date.parse(rel1.finishedAt as string));
      expect(rel1Raw).not.toContain("secret-app-log-line");
      expect(rel1Raw).not.toContain("shop.example.com");

      // Second deploy with release command + 0028 D9 migration record: preserves previous record.
      seedApp(MIGRATION_PLAN);
      const second = runSwitch(MIGRATION_PLAN, [IMAGE_B], { ALEMBIC_HEAD: "rev001 (head)" });
      expect(second.status, second.output).toBe(0);

      const prevRaw = read(appPath(MIGRATION_PLAN, PREVIOUS_RELEASE_RECORD));
      expect(prevRaw).toBe(rel1Raw);
      expect(existsSync(appPath(MIGRATION_PLAN, `${PREVIOUS_RELEASE_RECORD}.new`))).toBe(false);

      const schemaContent = read(appPath(MIGRATION_PLAN, `.schema/${HEX_B}`));
      expect(schemaContent).toBe("version=rev001\n");
      const expectedHash = sha256Hex(schemaContent ?? "");

      const rel2 = JSON.parse(read(appPath(MIGRATION_PLAN, RELEASE_RECORD)) ?? "{}") as Record<
        string,
        unknown
      >;
      expect(rel2).toEqual({
        digest: IMAGE_B,
        finishedAt: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/),
        finishedAtMs: expect.any(Number),
        outcome: "finished",
        releaseCommandRan: true,
        migrationRecord: expectedHash,
      });

      // Third deploy with identical migration state: matching migrationRecord hashes.
      const third = runSwitch(MIGRATION_PLAN, [IMAGE_C], { ALEMBIC_HEAD: "rev001 (head)" });
      expect(third.status, third.output).toBe(0);
      const rel3 = JSON.parse(read(appPath(MIGRATION_PLAN, RELEASE_RECORD)) ?? "{}") as Record<
        string,
        unknown
      >;
      const prev3 = JSON.parse(
        read(appPath(MIGRATION_PLAN, PREVIOUS_RELEASE_RECORD)) ?? "{}",
      ) as Record<string, unknown>;
      expect(rel3.digest).toBe(IMAGE_C);
      expect(prev3.digest).toBe(IMAGE_B);
      expect(rel3.migrationRecord).toBe(expectedHash);
      expect(prev3.migrationRecord).toBe(expectedHash);

      // Failed deploy leaves .release and .release.previous completely untouched.
      const failed = runSwitch(MIGRATION_PLAN, [IMAGE_A], { UNHEALTHY: "1" });
      expect(failed.status).toBe(1);
      expect(JSON.parse(read(appPath(MIGRATION_PLAN, RELEASE_RECORD)) ?? "{}").digest).toBe(
        IMAGE_C,
      );
      expect(
        JSON.parse(read(appPath(MIGRATION_PLAN, PREVIOUS_RELEASE_RECORD)) ?? "{}").digest,
      ).toBe(IMAGE_B);

      // Workflow rollback after outside health check restores .release.previous back to .release:
      // the third run's start left the version before it and the marker of its switch.
      write(appPath(MIGRATION_PLAN, ".env.previous"), `APP_IMAGE=${IMAGE_B}\n`);
      write(appPath(MIGRATION_PLAN, ".start.switched"), "");
      const back = runSh(rollbackCommands(MIGRATION_PLAN), [IMAGE_C], {
        WORK: work,
        OPSCREW_APPS_DIR: appsDir(),
        OPSCREW_EDGE_DIR: edgeDir(),
      });
      expect(back.status, back.output).toBe(0);
      expect(back.stdout.split("\n").at(-1)).toBe("restored");
      expect(JSON.parse(read(appPath(MIGRATION_PLAN, RELEASE_RECORD)) ?? "{}").digest).toBe(
        IMAGE_B,
      );
    });

    it("refuses deploys when .controllers/paused exists, never leaks secrets, and allows explicit rollbacks", () => {
      const stagingEnv = {
        name: "staging",
        deploySource: { from: "main" as const },
      };
      const staging = inEnvironment(BASE_PLAN, stagingEnv);
      seedApp(staging);
      expect(runSwitch(staging, [IMAGE_A]).status).toBe(0);
      write(appPath(staging, ".env.previous"), `APP_IMAGE=${IMAGE_A}\n`);
      const beforeEnv = read(appPath(staging, ".env"));
      const beforeRel = read(appPath(staging, RELEASE_RECORD));
      const beforeOutcome = read(appPath(staging, START_OUTCOME));

      const secretValue = fakeSecret("github-pat");
      write(
        appPath(staging, CONTROLLER_PAUSED_FILE),
        JSON.stringify({
          reason: "crash-loop-rollback",
          fromDigest: IMAGE_B,
          toDigest: IMAGE_A,
          pausedAt: "2026-12-04T17:30:00Z",
          leakedSecret: secretValue,
          databaseUrl: `postgres://user:${secretValue}@10.0.0.5/app`,
        }),
      );

      // Standard deploy is refused without touching running container, .env, .release or .start.outcome.
      rmSync(`${work}/docker.log`, { force: true });
      const refused = runSwitch(staging, [IMAGE_C]);
      expect(refused.status).toBe(1);
      expect(refused.output).toContain(
        `::error::Deploys of ${staging.app.name} are paused after an automatic rollback (from ${IMAGE_B} to ${IMAGE_A} at 2026-12-04T17:30:00Z), so OpsCrew refused this deploy and changed nothing.`,
      );
      expect(refused.output).toContain("npx opscrew rollback --env staging --resume");
      expect(refused.output).not.toContain(secretValue);
      expect(refused.output).not.toContain("10.0.0.5");
      expect(read(appPath(staging, ".env"))).toBe(beforeEnv);
      expect(read(appPath(staging, RELEASE_RECORD))).toBe(beforeRel);
      expect(read(appPath(staging, START_OUTCOME))).toBe(beforeOutcome);
      expect(read(`${work}/docker.log`)).toBe("docker logout ghcr.io\n");

      // Malicious / secret-only .controllers/paused never leaks any content and still refuses.
      write(
        appPath(staging, CONTROLLER_PAUSED_FILE),
        `SECRET_TOKEN=${secretValue}\nfromDigest=$(whoami); rm -rf /\npausedAt=not-a-timestamp\n`,
      );
      const refusedSecret = runSwitch(staging, [IMAGE_C]);
      expect(refusedSecret.status).toBe(1);
      expect(refusedSecret.output).toContain(
        `::error::Deploys of ${staging.app.name} are paused after an automatic rollback, so OpsCrew refused this deploy and changed nothing.`,
      );
      expect(refusedSecret.output).toContain("npx opscrew rollback --env staging --resume");
      expect(refusedSecret.output).not.toContain(secretValue);
      expect(refusedSecret.output).not.toContain("whoami");

      // Multi-app plan includes --app <key> --env <env> --resume.
      const further = inEnvironment(ofApp(BASE_PLAN, "docs"), stagingEnv);
      seedApp(further);
      write(appPath(further, CONTROLLER_PAUSED_FILE), "");
      const refusedFurther = runSwitch(further, [IMAGE_C]);
      expect(refusedFurther.status).toBe(1);
      expect(refusedFurther.output).toContain(
        "npx opscrew rollback --app docs --env staging --resume",
      );

      // Canary start is also refused while paused.
      seedApp(CANARY_PLAN);
      write(appPath(CANARY_PLAN, CONTROLLER_PAUSED_FILE), "");
      const refusedCanary = runSwitch(CANARY_PLAN, [IMAGE_C, "canary", "10"]);
      expect(refusedCanary.status).toBe(1);
      expect(refusedCanary.output).toContain("npx opscrew rollback --env prod --resume");

      // Explicit rollback (MODE=rollback) is NOT refused while .controllers/paused exists.
      const rollbackRun = runSwitch(staging, [IMAGE_B, "rollback"], { LOCAL_IMAGES: IMAGE_B });
      expect(rollbackRun.status, rollbackRun.output).toBe(0);
      expect(read(appPath(staging, ".env"))).toBe(`APP_IMAGE=${IMAGE_B}\n`);
    });

    it("saves executable .controllers/start.sh from the deploy step and invokes it cleanly in rollback mode without release command, DB step, registry login, or uploaded TLS .new files", () => {
      const originPlan = withPlan(MIGRATION_PLAN, {});
      const ctx = {
        ...testContext({ acmeEmail: "ops@example.com" }),
        originTls: { hostnames: ["shop.example.com"] },
      };
      const steps = parse(workflowWithScripts(originPlan, ctx).content).jobs.deploy.steps as Array<{
        id?: string;
        run?: string;
      }>;
      const startRun = steps.find((s) => s.id === "start")?.run ?? "";

      seedApp(originPlan, {
        acmeEmail: "ops@example.com",
        originTls: { hostnames: ["shop.example.com"] },
      });
      write(appPath(originPlan, "edge/tls/pull.pem"), "PULL-CA\n");
      write(`${edgeDir()}/tls/shop/origin.pem.new`, "ORIGIN-CERT\n");
      write(`${edgeDir()}/tls/shop/origin.key.new`, "ORIGIN-KEY\n");
      write(appPath(originPlan, ".env"), `APP_IMAGE=${IMAGE_A}\n`);

      const runnerTemp = `${work}/runner-temp`;
      mkdirSync(runnerTemp, { recursive: true });
      const ghOutput = `${work}/gh-output`;
      writeFileSync(ghOutput, "");

      const sshHarness = [
        'export PATH="$(cd "$WORK/bin" && pwd):$PATH"',
        "ssh() {",
        '  while [[ "$1" != deploy@* ]]; do shift; done',
        "  shift",
        '  if [[ "$1" == sh && "$2" == -s ]]; then',
        "    shift 3",
        '    local script; script="$(cat)"',
        '    printf "%s\\n" "${script//\\/srv\\//$WORK/srv/}" | sh -s -- "$@"',
        "  else",
        '    sh -c "${*//\\/srv\\//$WORK/srv/}"',
        "  fi",
        "}",
      ].join("\n");

      const stepFile = `${work}/start-step.sh`;
      writeFileSync(stepFile, `${sshHarness}\n${startRun}\n`);

      // Run the workflow's start step to deploy IMAGE_B (runs release command and saves .controllers/start.sh).
      const deployRes = spawnSync("bash", [stepFile], {
        env: {
          ...process.env,
          WORK: work,
          HOST: "203.0.113.10",
          IMAGE: IMAGE_B,
          TAG: "ghcr.io/acme/shop:bbbbbbb",
          MODE: "deploy",
          REGISTRY_TOKEN: fakeSecret("github-pat"),
          GITHUB_ACTOR: "octocat",
          RUNNER_TEMP: runnerTemp,
          GITHUB_OUTPUT: ghOutput,
          ALEMBIC_HEAD: "rev001 (head)",
        },
        encoding: "utf8",
      });
      expect(deployRes.status, `${deployRes.stdout}${deployRes.stderr}`).toBe(0);

      const keptPath = appPath(originPlan, KEPT_START_SCRIPT);
      expect(existsSync(keptPath)).toBe(true);
      expect(existsSync(`${keptPath}.new`)).toBe(false);
      const keptContent = read(keptPath) ?? "";
      expect(keptContent.startsWith("#!/bin/sh\n")).toBe(true);
      if (process.platform !== "win32") {
        expect(statSync(keptPath).mode & 0o777).toBe(0o700);
      }
      expect(read(appPath(originPlan, ".env"))).toBe(`APP_IMAGE=${IMAGE_B}\n`);
      expect(read(appPath(originPlan, ".env.previous"))).toBe(`APP_IMAGE=${IMAGE_A}\n`);
      expect(read(`${edgeDir()}/tls/shop/origin.pem`)).toBe("ORIGIN-CERT\n");
      expect(read(`${edgeDir()}/tls/shop/origin.key`)).toBe("ORIGIN-KEY\n");
      expect(existsSync(`${edgeDir()}/tls/shop/origin.pem.new`)).toBe(false);

      // Now simulate ADR 0042 PR 3's crash-loop controller invoking .controllers/start.sh <IMAGE_A> rollback:
      // - NO registry login (PULL_FAIL=1 proves pull is skipped when image is local)
      // - NO release command (RELEASE_FORBID=1 proves compose run release is never invoked)
      // - NO database step (no .rollback-database file -> database=keep)
      // - NO uploaded origin.pem.new / origin.key.new (live TLS files preserved untouched)
      // - .env updated to IMAGE_A, .env.previous preserved
      rmSync(`${work}/release-runs.log`, { force: true });
      const rollbackRes = spawnSync(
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
            LOCAL_IMAGES: IMAGE_A,
            PULL_FAIL: "1",
            RELEASE_FORBID: "1",
          },
          encoding: "utf8",
        },
      );
      expect(rollbackRes.status, `${rollbackRes.stdout}${rollbackRes.stderr}`).toBe(0);
      expect(rollbackRes.stdout).toContain(
        "A rollback runs no release command: the data and the schema stay as they are.",
      );
      expect(existsSync(`${work}/release-runs.log`)).toBe(false);
      expect(read(appPath(originPlan, ".env"))).toBe(`APP_IMAGE=${IMAGE_A}\n`);
      expect(read(appPath(originPlan, ".env.previous"))).toBe(`APP_IMAGE=${IMAGE_A}\n`);
      expect(read(`${edgeDir()}/tls/shop/origin.pem`)).toBe("ORIGIN-CERT\n");
      expect(read(`${edgeDir()}/tls/shop/origin.key`)).toBe("ORIGIN-KEY\n");
      expect(read(`${work}/routes/shop`)?.trim()).toContain(IMAGE_A);

      const relAfterRollback = JSON.parse(
        read(appPath(originPlan, RELEASE_RECORD)) ?? "{}",
      ) as Record<string, unknown>;
      expect(relAfterRollback.digest).toBe(IMAGE_A);
      expect(relAfterRollback.outcome).toBe("finished");
      expect(relAfterRollback.releaseCommandRan).toBe(false);
    });

    it("refuses paused deploys at the job's first server contact before any upload, env write, .env.previous, or extra-server mutation", () => {
      const secretValue = fakeSecret("github-pat");
      const sshAndScpHarness = [
        'export PATH="$(cd "$WORK/bin" && pwd):$PATH"',
        "ssh() {",
        '  while [[ "$1" != deploy@* ]]; do shift; done',
        "  shift",
        '  sh -c "${*//\\/srv\\//$WORK/srv/}"',
        "}",
        "scp() {",
        '  echo "scp $*" >> "$WORK/scp.log"',
        '  echo "scp must not run while paused" >&2',
        "  exit 99",
        "}",
      ].join("\n");

      // Single-server: Upload step stops BEFORE mkdir, scp, app.env, db.env, snapshot.sh.
      seedApp(BASE_PLAN);
      write(appPath(BASE_PLAN, "compose.yaml"), "ORIGINAL_COMPOSE\n");
      write(appPath(BASE_PLAN, "app.env"), "APP_SECRET=original\n");
      write(appPath(BASE_PLAN, ".env"), `APP_IMAGE=${IMAGE_A}\n`);
      write(appPath(BASE_PLAN, ".env.previous"), `APP_IMAGE=${IMAGE_B}\n`);
      write(appPath(BASE_PLAN, ".database.changed"), "previous-marker\n");
      write(
        appPath(BASE_PLAN, CONTROLLER_PAUSED_FILE),
        JSON.stringify({
          fromDigest: IMAGE_B,
          toDigest: IMAGE_A,
          pausedAt: "2026-12-04T18:00:00Z",
          secret: secretValue,
        }),
      );

      const singleSteps = parse(workflowWithScripts(BASE_PLAN, testContext()).content).jobs.deploy
        .steps as Array<{ name?: string; run?: string }>;
      const uploadRun =
        singleSteps.find((s) => s.name === "Upload runtime files and environment")?.run ?? "";
      const uploadFile = `${work}/upload-step.sh`;
      writeFileSync(uploadFile, `${sshAndScpHarness}\n${uploadRun}\n`);

      for (const mode of ["deploy", "canary"]) {
        const res = spawnSync("bash", [uploadFile], {
          env: {
            ...process.env,
            WORK: work,
            HOST: "203.0.113.10",
            MODE: mode,
            OPSCREW_APP_ENV: "APP_SECRET=mutated",
            OPSCREW_DB_ENV: "POSTGRES_PASSWORD=mutated",
          },
          encoding: "utf8",
        });
        expect(res.status, `${res.stdout}${res.stderr}`).toBe(1);
        expect(res.stdout).toContain(
          `::error::Deploys of ${BASE_PLAN.app.name} are paused after an automatic rollback (from ${IMAGE_B} to ${IMAGE_A} at 2026-12-04T18:00:00Z), so OpsCrew refused this deploy and changed nothing.`,
        );
        expect(res.stdout).toContain("npx opscrew rollback --env prod --resume");
        expect(res.stdout).not.toContain(secretValue);
        expect(res.stderr).not.toContain(secretValue);
        expect(existsSync(`${work}/scp.log`)).toBe(false);
        expect(read(appPath(BASE_PLAN, "compose.yaml"))).toBe("ORIGINAL_COMPOSE\n");
        expect(read(appPath(BASE_PLAN, "app.env"))).toBe("APP_SECRET=original\n");
        expect(read(appPath(BASE_PLAN, ".env"))).toBe(`APP_IMAGE=${IMAGE_A}\n`);
        expect(read(appPath(BASE_PLAN, ".env.previous"))).toBe(`APP_IMAGE=${IMAGE_B}\n`);
        expect(read(appPath(BASE_PLAN, ".database.changed"))).toBe("previous-marker\n");
      }

      // Multi-server: `outgoing` step stops BEFORE extra-server steps on deploy, and passes on rollback.
      const multiPlan = splitPlan();
      const multiSteps = parse(workflowWithScripts(multiPlan, testContext()).content).jobs.deploy
        .steps as Array<{ id?: string; run?: string }>;
      const outgoingRun = multiSteps.find((s) => s.id === "outgoing")?.run ?? "";
      const outgoingFile = `${work}/outgoing-step.sh`;
      const ghOutput = `${work}/gh-output-multi`;
      writeFileSync(ghOutput, "");
      writeFileSync(outgoingFile, `${sshAndScpHarness}\n${outgoingRun}\n`);

      const multiRefused = spawnSync("bash", [outgoingFile], {
        env: {
          ...process.env,
          WORK: work,
          HOST: "203.0.113.10",
          MODE: "deploy",
          GITHUB_OUTPUT: ghOutput,
        },
        encoding: "utf8",
      });
      expect(multiRefused.status, `${multiRefused.stdout}${multiRefused.stderr}`).toBe(1);
      expect(multiRefused.stdout).toContain("npx opscrew rollback --env prod --resume");
      expect(multiRefused.stdout).not.toContain(secretValue);

      const multiRollback = spawnSync("bash", [outgoingFile], {
        env: {
          ...process.env,
          WORK: work,
          HOST: "203.0.113.10",
          MODE: "rollback",
          GITHUB_OUTPUT: ghOutput,
        },
        encoding: "utf8",
      });
      expect(multiRollback.status, `${multiRollback.stdout}${multiRollback.stderr}`).toBe(0);
      expect(read(ghOutput)).toContain(`image=${IMAGE_A}`);
    });

    it("warns without failing a healthy deploy when saving .controllers/start.sh fails", () => {
      seedApp(BASE_PLAN);
      write(appPath(BASE_PLAN, ".env"), `APP_IMAGE=${IMAGE_A}\n`);
      const runnerTemp = `${work}/runner-temp-warn`;
      mkdirSync(runnerTemp, { recursive: true });
      const ghOutput = `${work}/gh-output-warn`;
      writeFileSync(ghOutput, "");

      const steps = parse(workflowWithScripts(BASE_PLAN, testContext()).content).jobs.deploy
        .steps as Array<{ id?: string; run?: string }>;
      const startRun = steps.find((s) => s.id === "start")?.run ?? "";
      const sshHarness = [
        'export PATH="$(cd "$WORK/bin" && pwd):$PATH"',
        "ssh() {",
        '  while [[ "$1" != deploy@* ]]; do shift; done',
        "  shift",
        '  if [[ "$1" == sh && "$2" == -s ]]; then',
        "    shift 3",
        '    local script; script="$(cat)"',
        '    printf "%s\\n" "${script//\\/srv\\//$WORK/srv/}" | sh -s -- "$@"',
        '  elif [[ "$*" == *".controllers/start.sh"* ]]; then',
        "    cat > /dev/null",
        '    echo "simulated ssh failure" >&2',
        "    return 255",
        "  else",
        '    sh -c "${*//\\/srv\\//$WORK/srv/}"',
        "  fi",
        "}",
      ].join("\n");
      const stepFile = `${work}/start-warn.sh`;
      writeFileSync(stepFile, `${sshHarness}\n${startRun}\n`);

      const res = spawnSync("bash", [stepFile], {
        env: {
          ...process.env,
          WORK: work,
          HOST: "203.0.113.10",
          IMAGE: IMAGE_B,
          TAG: "ghcr.io/acme/shop:bbbbbbb",
          MODE: "deploy",
          REGISTRY_TOKEN: fakeSecret("github-pat"),
          GITHUB_ACTOR: "octocat",
          RUNNER_TEMP: runnerTemp,
          GITHUB_OUTPUT: ghOutput,
        },
        encoding: "utf8",
      });
      expect(res.status, `${res.stdout}${res.stderr}`).toBe(0);
      expect(res.stdout).toContain(
        "::warning::The deploy succeeded, but OpsCrew could not save the kept start script (.controllers/start.sh) on the server. The next deploy will try again.",
      );
      expect(read(appPath(BASE_PLAN, ".env"))).toBe(`APP_IMAGE=${IMAGE_B}\n`);
    });

    it("unconditionally ignores .rollback-database and skips flock when OPSCREW_CONTROLLER_ROLLBACK=1 in rollback mode", () => {
      const snapPlan = DeployPlanSchema.parse({
        ...MIGRATION_PLAN,
        deploy: { snapshots: true },
      });
      seedApp(snapPlan);
      write(appPath(snapPlan, ".env"), `APP_IMAGE=${IMAGE_B}\n`);
      // Seed a fake snapshot.sh that explodes if called (proving controller rollback stays keep-only).
      write(
        appPath(snapPlan, "snapshot.sh"),
        '#!/bin/sh\necho "snapshot.sh $*" >> "$WORK/snapshot.log"\nexit 99\n',
      );
      // Fake flock that fails on fd 7 (.start.lock), modeling .start.lock already held on another
      // fd by crash-loop.sh (where re-taking flock 7 would deadlock) while fd 9 (edge .lock) works.
      fakeBin(work, {
        flock:
          '#!/bin/sh\necho "flock $*" >> "$WORK/flock.log"\ncase " $* " in *" 7 "*) exit 99 ;; esac\n',
      });
      // Seed a valid, unexpired .rollback-database approval targeting IMAGE_A with choice=snapshot.
      const future = Math.floor(Date.now() / 1000) + 3600;
      const approval = `version=${HEX_A}\nchoice=snapshot\nexpires=${future}\n`;
      write(appPath(snapPlan, ".rollback-database"), approval);

      const res = runSwitch(snapPlan, [IMAGE_A, "rollback"], {
        OPSCREW_CONTROLLER_ROLLBACK: "1",
        LOCAL_IMAGES: IMAGE_A,
        PULL_FAIL: "1",
        RELEASE_FORBID: "1",
      });
      expect(res.status, res.output).toBe(0);
      expect(read(`${work}/flock.log`) ?? "").not.toContain("7");
      expect(existsSync(`${work}/snapshot.log`)).toBe(false);
      expect(existsSync(appPath(snapPlan, ".database.changed"))).toBe(false);
      // The approval file was not even consumed by the controller rollback.
      expect(read(appPath(snapPlan, ".rollback-database"))).toBe(approval);
      expect(read(appPath(snapPlan, ".env"))).toBe(`APP_IMAGE=${IMAGE_A}\n`);

      // Non-rollback deploy MUST still take flock 7 even if OPSCREW_CONTROLLER_ROLLBACK=1 is set.
      rmSync(`${work}/flock.log`, { force: true });
      const deployRes = runSwitch(snapPlan, [IMAGE_C, "deploy"], {
        OPSCREW_CONTROLLER_ROLLBACK: "1",
      });
      expect(deployRes.status).toBe(99);
      expect(read(`${work}/flock.log`)).toBe("flock 7\n");
    });

    it("fails closed without writing finishedAtMs: 0 when date +%s is unavailable", () => {
      seedApp(BASE_PLAN);
      fakeBin(work, {
        date: '#!/bin/sh\necho "2026-12-04T17:30:00Z %s"\n',
      });
      const res = runSwitch(BASE_PLAN, [IMAGE_A]);
      expect(res.status, res.output).toBe(0);
      expect(existsSync(appPath(BASE_PLAN, RELEASE_RECORD))).toBe(false);
      expect(read(appPath(BASE_PLAN, ".env"))).toBe(`APP_IMAGE=${IMAGE_A}\n`);
    });
  },
);
