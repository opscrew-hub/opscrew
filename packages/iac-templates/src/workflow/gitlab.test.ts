// biome-ignore-all lint/suspicious/noTemplateCurlyInString: shell syntax, not JavaScript templates.
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { findExecutable } from "@opscrew/core";
import { type DeployPlan, DeployPlanSchema } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { parseAllDocuments } from "yaml";
import { testContext, testPlan, testServices } from "../__fixtures__/plans";
import { IMAGES } from "../pins";
import { splitPlan } from "./__fixtures__/plans";
import { renderGitLabPipeline } from "./gitlab";
import { renderWorkflow } from "./index";

const SH_BIN = findExecutable("sh");
const BASH_BIN = findExecutable("bash");

/**
 * The YAML documents of a rendered pipeline file, each checked to parse without errors: the
 * `spec:inputs` header and the jobs for `.gitlab-ci.yml`, the jobs alone for an included file.
 */
function documentsOf(content: string): Array<Record<string, Record<string, unknown>>> {
  return parseAllDocuments(content).map((doc) => {
    expect(doc.errors).toEqual([]);
    return doc.toJS() as Record<string, Record<string, unknown>>;
  });
}

/** The jobs (and top-level keys) of a rendered pipeline file: its last YAML document. */
function jobsOf(content: string): Record<string, Record<string, unknown>> {
  const docs = documentsOf(content);
  return docs[docs.length - 1] as Record<string, Record<string, unknown>>;
}

/** `plan` as the environment `name`'s plan, as design writes it (`<app>-<name>`, its own path). */
function inGitLabEnvironment(
  plan: DeployPlan,
  name: string,
  environment: Record<string, unknown> = {},
): DeployPlan {
  return DeployPlanSchema.parse({
    ...plan,
    app: { ...plan.app, name: `${plan.app.name}-${name}` },
    environment: { name, ...environment },
    cicd: { ...plan.cicd, workflowPath: undefined },
  });
}

/** `plan` as the further app `key`'s. */
function ofGitLabApp(plan: DeployPlan, key: string): DeployPlan {
  const { dir: _dir, ...infra } = plan.infra;
  return DeployPlanSchema.parse({
    ...plan,
    app: { ...plan.app, key, name: key },
    infra,
    cicd: { ...plan.cicd, workflowPath: undefined },
  });
}

/** Every job of a rendered pipeline: the entries with a `script`. */
function jobEntries(content: string): Array<[string, Record<string, unknown>]> {
  return Object.entries(jobsOf(content)).filter(
    ([, value]) => typeof value === "object" && value !== null && "script" in value,
  );
}

/** The script of the job `id` in `jobs`, its items joined. */
function scriptOf(jobs: Record<string, Record<string, unknown>>, id: string): string {
  return ((jobs[id]?.script as string[] | undefined) ?? []).join("\n");
}

const DIGEST = `sha256:${"b".repeat(64)}`;
const RUNNING = `sha256:${"a".repeat(64)}`;

function gitlabPlan(overrides: Record<string, unknown> = {}) {
  const base = testPlan({ domain: "shop.example.com" });
  return DeployPlanSchema.parse({
    ...base,
    cicd: {
      ...base.cicd,
      provider: "gitlab-ci",
      registry: "gitlab-registry",
      workflowPath: undefined,
    },
    ...overrides,
  });
}

describe("GitLab CI pipeline rendering (042)", () => {
  it("renders digest-pinned .gitlab-ci.yml with build args/secrets, env files, origin TLS, and server registry login", () => {
    const base = testPlan({ domain: "shop.example.com" });
    const plan = gitlabPlan({
      app: {
        ...base.app,
        dockerfile: "docker/app.Dockerfile",
        buildContext: "apps/web",
      },
      services: testServices({ postgres: true, redis: true }),
    });
    expect(plan.cicd.workflowPath).toBe(".gitlab-ci.yml");

    const file = renderWorkflow(plan, {
      ...testContext(),
      originTls: { hostnames: ["shop.example.com"] },
      additions: true,
    });
    expect(file.path).toBe(".gitlab-ci.yml");

    const parsed = jobsOf(file.content);
    expect(parsed.stages).toEqual(["build", "deploy", "verify", "cleanup"]);

    // Every job image & service is digest-pinned from pins.ts (zero floating tags).
    expect(parsed.build?.image).toBe(IMAGES.dockerCli.ref);
    expect(parsed.build?.services).toEqual([IMAGES.dockerDind.ref]);
    expect(parsed.deploy?.image).toBe(IMAGES.alpine.ref);
    expect(parsed.verify?.image).toBe(IMAGES.curl.ref);
    expect(parsed.rollback?.image).toBe(IMAGES.alpine.ref);

    // Build uses plan.app.dockerfile, buildContext, OPSCREW_BUILD_ENV, OPSCREW_BUILD_SECRETS, and $CI_JOB_TOKEN.
    const buildScript = ((parsed.build?.script as string[] | undefined) ?? []).join("\n");
    expect(buildScript).toContain("$CI_JOB_TOKEN");
    expect(buildScript).toContain("$CI_REGISTRY_USER");
    expect(buildScript).toContain("-f 'docker/app.Dockerfile'");
    expect(buildScript).toContain("'apps/web'");
    expect(buildScript).toContain("OPSCREW_BUILD_ENV");
    expect(buildScript).toContain("OPSCREW_BUILD_SECRETS");
    expect(buildScript).toContain("--build-arg");
    expect(buildScript).toContain("--secret");

    // Deploy writes app.env, service env files, OPSCREW_ORIGIN_TLS, additions, logs into registry, and logs out on exit.
    expect(parsed.deploy?.resource_group).toBe("opscrew-shop");
    expect(parsed.deploy?.environment).toEqual({
      name: "production",
      url: "https://shop.example.com",
    });
    const deployScript = ((parsed.deploy?.script as string[] | undefined) ?? []).join("\n");
    expect(deployScript).toContain("OPSCREW_HOST");
    expect(deployScript).toContain("OPSCREW_SSH_PRIVATE_KEY");
    expect(deployScript).toContain("OPSCREW_SSH_KNOWN_HOSTS");
    expect(deployScript).toContain("OPSCREW_APP_ENV");
    expect(deployScript).toContain("cat > /srv/apps/shop/.upload/app.env");
    expect(deployScript).toContain("OPSCREW_SERVICE_DB_ENV");
    expect(deployScript).toContain("cat > /srv/apps/shop/.upload/db.env");
    expect(deployScript).toContain("OPSCREW_SERVICE_CACHE_ENV");
    expect(deployScript).toContain("cat > /srv/apps/shop/.upload/cache.env");
    expect(deployScript).toContain("OPSCREW_ORIGIN_TLS");
    expect(deployScript).toContain("/srv/edge/tls/shop/origin.pem.new");
    expect(deployScript).toContain("/srv/edge/tls/shop/origin.key.new");
    expect(deployScript).toContain("opscrew/proxy/additions.caddy");
    expect(deployScript).toContain("DOCKER_CONFIG=/srv/apps/shop/.docker docker login");
    expect(deployScript).toContain("DOCKER_CONFIG=/srv/apps/shop/.docker docker logout");
    expect(deployScript).toContain("StrictHostKeyChecking=yes");
    expect(deployScript).toContain("kamal-proxy");
  });

  it("writes release.db.env and worker.db.env when postgres uses separate logins and pgbouncer", () => {
    const [db] = testServices({ postgres: true });
    const plan = gitlabPlan({
      services: [
        {
          ...db,
          options: { logins: "separate", pooler: "pgbouncer" },
        },
      ],
    });
    const file = renderWorkflow(plan, testContext());
    const parsed = jobsOf(file.content);
    const deployScript = ((parsed.deploy?.script as string[] | undefined) ?? []).join("\n");
    expect(deployScript).toContain("OPSCREW_RELEASE_DB_ENV");
    expect(deployScript).toContain("cat > /srv/apps/shop/.upload/release.db.env");
    expect(deployScript).toContain("Missing or empty OPSCREW_RELEASE_DB_ENV");
    expect(deployScript).toContain("opscrew provision");
    expect(deployScript.indexOf("Missing or empty OPSCREW_RELEASE_DB_ENV")).toBeLessThan(
      deployScript.indexOf("cat > /srv/apps/shop/.upload/app.env"),
    );
    expect(deployScript).toContain("OPSCREW_WORKER_DB_ENV");
    expect(deployScript).toContain("cat > /srv/apps/shop/.upload/worker.db.env");
    expect(deployScript).toContain("OPSCREW_SERVICE_DB_ENV");
    expect(deployScript).toContain("cat > /srv/apps/shop/.upload/db.env");
  });

  it.skipIf(!SH_BIN)(
    "refuses a separate-login GitLab deploy when OPSCREW_RELEASE_DB_ENV is absent or empty",
    () => {
      const sh = SH_BIN as string;
      const [db] = testServices({ postgres: true });
      const plan = gitlabPlan({
        services: [{ ...db, options: { logins: "separate" } }],
      });
      const file = renderWorkflow(plan, testContext());
      const parsed = jobsOf(file.content);
      const deployLines = (parsed.deploy?.script as string[] | undefined) ?? [];
      const checkItems = deployLines.filter(
        (line) =>
          line.startsWith("RELEASE_DB_ENV_CONTENT=") &&
          line.includes("\nunset RELEASE_DB_ENV_CONTENT"),
      );
      expect(checkItems).toHaveLength(1);
      const checkSnippet = ["set -eu", checkItems[0] as string].join("\n");

      const dir = mkdtempSync(join(tmpdir(), "opscrew-gitlab-release-db-"));
      try {
        for (const value of [undefined, "", "  \n\t "]) {
          const env: NodeJS.ProcessEnv = { ...process.env };
          delete env.OPSCREW_RELEASE_DB_ENV;
          if (value !== undefined) env.OPSCREW_RELEASE_DB_ENV = value;
          const bad = spawnSync(sh, ["-c", checkSnippet], { cwd: dir, env, encoding: "utf8" });
          expect(bad.status).not.toBe(0);
          expect(bad.stderr).toContain("OPSCREW_RELEASE_DB_ENV");
          expect(bad.stderr).toContain("opscrew provision");
        }

        // Inline value succeeds without printing secret.
        const inlineOk = spawnSync(sh, ["-c", checkSnippet], {
          cwd: dir,
          env: {
            ...process.env,
            OPSCREW_RELEASE_DB_ENV: "DATABASE_URL=postgres://app_owner:gl-secret@db:5432/app",
          },
          encoding: "utf8",
        });
        expect(inlineOk.status, inlineOk.stderr).toBe(0);
        expect(`${inlineOk.stdout}\n${inlineOk.stderr}`).not.toContain("gl-secret");

        // File-type GitLab CI variable: empty file fails, populated file succeeds.
        const emptyFile = join(dir, "empty.env");
        const validFile = join(dir, "valid.env");
        writeFileSync(emptyFile, "   \n", "utf8");
        writeFileSync(
          validFile,
          "DATABASE_URL=postgres://app_owner:gl-file-secret@db:5432/app\n",
          "utf8",
        );

        const fileFail = spawnSync(sh, ["-c", checkSnippet], {
          cwd: dir,
          env: { ...process.env, OPSCREW_RELEASE_DB_ENV: emptyFile.replace(/\\/g, "/") },
          encoding: "utf8",
        });
        expect(fileFail.status).not.toBe(0);

        const fileOk = spawnSync(sh, ["-c", checkSnippet], {
          cwd: dir,
          env: { ...process.env, OPSCREW_RELEASE_DB_ENV: validFile.replace(/\\/g, "/") },
          encoding: "utf8",
        });
        expect(fileOk.status, fileOk.stderr).toBe(0);
        expect(`${fileOk.stdout}\n${fileOk.stderr}`).not.toContain("gl-file-secret");
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  it("respects custom cicd.registryHost and multi-app key in build and deploy", () => {
    const base = testPlan({ domain: "api.example.com" });
    const plan = gitlabPlan({
      app: { ...base.app, key: "api", name: "api" },
      cicd: {
        ...base.cicd,
        provider: "gitlab-ci",
        registry: "gitlab-registry",
        registryHost: "registry.company.internal",
        workflowPath: undefined,
      },
    });
    const file = renderWorkflow(plan, testContext());
    const parsed = jobsOf(file.content);
    const buildScript = scriptOf(parsed, "build-api");
    expect(buildScript).toContain("REGISTRY_HOST='registry.company.internal'");
    expect(buildScript).toContain('APP_IMAGE_BASE="${REGISTRY_HOST}/${PROJECT_PATH_LOWER}/api"');
    const deployScript = scriptOf(parsed, "deploy-api");
    expect(deployScript).toContain("REGISTRY_HOST='registry.company.internal'");
  });

  it("tags jobs for the server's self-hosted GitLab Runner and skips SSH when runner is server", () => {
    const base = testPlan({ domain: "staging.example.com" });
    const plan = gitlabPlan({
      app: { ...base.app, name: "shop-staging" },
      environment: { name: "staging", runner: "server" },
    });
    expect(plan.cicd.workflowPath).toBe(".gitlab/opscrew-deploy-staging.yml");
    const file = renderWorkflow(plan, testContext());
    const parsed = jobsOf(file.content);

    // The production server never builds.
    expect(parsed["build-staging"]?.tags).toBeUndefined();
    expect(parsed["deploy-staging"]?.tags).toEqual(["opscrew-shop-staging"]);
    const deployScript = ((parsed["deploy-staging"]?.script as string[] | undefined) ?? []).join(
      "\n",
    );
    expect(deployScript).not.toContain("StrictHostKeyChecking");
    expect(deployScript).toContain("/srv/apps/shop-staging");
    expect(deployScript).toContain("OPSCREW_STAGING_APP_ENV");
    expect(deployScript).toContain("DOCKER_CONFIG=/srv/apps/shop-staging/.docker docker login");
  });

  it("renders merge-request preview_up and preview_down (on_stop) excluding forks with pinned images (ADR 0026)", () => {
    const base = testPlan();
    const plan = gitlabPlan({
      app: { ...base.app, name: "shop-preview" },
      dns: { provider: "cloudflare", zone: "example.com", proxied: true },
      environment: {
        name: "preview",
        previews: {
          domain: "preview.example.com",
          lifetimeDays: 7,
        },
      },
    });
    const file = renderWorkflow(plan, testContext());
    const parsed = jobsOf(file.content);
    // An included file: `.gitlab-ci.yml` holds the stages (cleanup among them).
    expect(file.path).toBe(".gitlab/opscrew-deploy-preview.yml");
    expect(parsed.stages).toBeUndefined();
    const up = parsed["preview_up-preview"];
    const down = parsed["preview_down-preview"];
    expect(up?.image).toBe(IMAGES.dockerCli.ref);
    expect(up?.services).toEqual([IMAGES.dockerDind.ref]);
    expect(down?.image).toBe(IMAGES.alpine.ref);
    expect(down?.stage).toBe("cleanup");

    // Fork guard: source project must equal target project.
    expect(JSON.stringify(up?.rules)).toContain(
      "$CI_MERGE_REQUEST_SOURCE_PROJECT_ID == $CI_PROJECT_ID",
    );
    expect(up?.environment).toEqual({
      name: "review/preview/mr-$CI_MERGE_REQUEST_IID",
      on_stop: "preview_down-preview",
      auto_stop_in: "7 days",
    });
    expect(down?.environment).toEqual({
      name: "review/preview/mr-$CI_MERGE_REQUEST_IID",
      action: "stop",
    });
    const upScript = ((up?.script as string[] | undefined) ?? []).join("\n");
    expect(upScript).toContain("OPSCREW_PREVIEW_HOST");
    expect(upScript).toContain("OPSCREW_PREVIEW_SSH_PRIVATE_KEY");
    expect(upScript).toContain("up $CI_MERGE_REQUEST_IID $PREVIEW_IMAGE $CI_COMMIT_SHA");
    expect(upScript).toContain("PREVIEW_URL=");
    expect(upScript).toContain("opscrew-preview.json");
    expect(up?.artifacts).toEqual({
      reports: { dotenv: "preview.env" },
      paths: ["opscrew-preview.json"],
      expire_in: "7 days",
    });
    const downScript = ((down?.script as string[] | undefined) ?? []).join("\n");
    expect(downScript).toContain("down $CI_MERGE_REQUEST_IID");
  });

  it.skipIf(!SH_BIN)(
    "executes GitLab preview_up capture snippet for running, seed-failed, and rejects spoofed hostnames",
    () => {
      const sh = SH_BIN as string;
      const base = testPlan();
      const plan = gitlabPlan({
        app: { ...base.app, name: "shop-preview" },
        dns: { provider: "cloudflare", zone: "example.com", proxied: true },
        environment: {
          name: "preview",
          previews: { domain: "preview.example.com", lifetimeDays: 7 },
        },
      });
      const file = renderWorkflow(plan, testContext());
      const parsed = jobsOf(file.content);
      const upLines = (parsed["preview_up-preview"]?.script as string[] | undefined) ?? [];
      const captureSnippet = upLines.find((line) => line.includes("PREVIEW_HOST_RE="));
      expect(captureSnippet).toBeDefined();

      const runCase = (sshBody: string) => {
        const dir = mkdtempSync(join(tmpdir(), "opscrew-gl-preview-"));
        try {
          const script = [
            "set -eu",
            "ssh() {",
            "  cat >/dev/null",
            sshBody,
            "}",
            captureSnippet,
          ].join("\n");
          const res = spawnSync(sh, ["-c", script], {
            cwd: dir,
            env: {
              ...process.env,
              CI_JOB_TOKEN: "tok",
              SSH_OPTS: "",
              DEPLOY_HOST: "preview.host",
              CI_MERGE_REQUEST_IID: "42",
              PREVIEW_IMAGE: "registry.gitlab.com/acme/shop@sha256:abc",
              CI_COMMIT_SHA: "0123456789abcdef0123456789abcdef01234567",
            },
            encoding: "utf8",
          });
          const dotenv = existsSync(join(dir, "preview.env"))
            ? readFileSync(join(dir, "preview.env"), "utf8")
            : undefined;
          const json = existsSync(join(dir, "opscrew-preview.json"))
            ? readFileSync(join(dir, "opscrew-preview.json"), "utf8")
            : undefined;
          return { status: res.status, stdout: res.stdout, stderr: res.stderr, dotenv, json };
        } finally {
          rmSync(dir, { recursive: true, force: true });
        }
      };

      const running = runCase(
        'echo "starting..."\necho "opscrew-preview: running pr-42-k3x9q7m2ab.preview.example.com"\nexit 0',
      );
      expect(running.status, running.stderr).toBe(0);
      expect(running.stdout).toContain("starting...");
      expect(running.dotenv).toContain("PREVIEW_URL=https://pr-42-k3x9q7m2ab.preview.example.com");
      expect(running.dotenv).toContain("PREVIEW_STATE=running");
      expect(JSON.parse(running.json ?? "{}")).toMatchObject({
        url: "https://pr-42-k3x9q7m2ab.preview.example.com",
        state: "running",
        mr: 42,
        app: "shop-preview",
      });

      const seedFailed = runCase(
        'echo "seed error"\necho "opscrew-preview: seed-failed pr-42-k3x9q7m2ab.preview.example.com"\nexit 1',
      );
      expect(seedFailed.status, seedFailed.stderr).toBe(0);
      expect(seedFailed.stdout).toContain("seed error");
      expect(seedFailed.dotenv).toContain("PREVIEW_STATE=seed-failed");
      expect(JSON.parse(seedFailed.json ?? "{}")).toMatchObject({
        url: "https://pr-42-k3x9q7m2ab.preview.example.com",
        state: "seed-failed",
      });

      const spoofed = runCase('echo "opscrew-preview: running evil.attacker.test"\nexit 0');
      expect(spoofed.status).not.toBe(0);
      expect(spoofed.dotenv).toBeUndefined();
      expect(spoofed.json).toBeUndefined();
    },
  );

  it("refuses non-VPS targets if renderGitLabPipeline is invoked directly", () => {
    const plan = {
      ...testPlan({ domain: "shop.example.com" }),
      target: {
        provider: "portainer",
        mode: "portainer-stack",
        environmentId: 1,
        arch: "amd64",
        redeploy: "updater",
        web: { kind: "direct" },
      },
    } as unknown as DeployPlan;
    expect(() => renderGitLabPipeline(plan, testContext())).toThrow(/cloud server and own-server/);
  });

  it("keeps GitHub Actions workflows completely unchanged", () => {
    const gh = testPlan({ domain: "shop.example.com" });
    expect(gh.cicd.provider).toBe("github-actions");
    expect(gh.cicd.workflowPath).toBe(".github/workflows/opscrew-deploy.yml");
    const file = renderWorkflow(gh, testContext());
    expect(file.path).toBe(".github/workflows/opscrew-deploy.yml");
    expect(file.content).toContain("runs-on:");
  });

  it.skipIf(!SH_BIN)(
    "executes generated build and logout shell snippets safely under POSIX sh",
    () => {
      const plan = gitlabPlan();
      const file = renderWorkflow(plan, testContext());
      const parsed = jobsOf(file.content);
      const buildLines = (parsed.build?.script as string[] | undefined) ?? [];
      const deployLines = (parsed.deploy?.script as string[] | undefined) ?? [];
      const afterLines = (parsed.deploy?.after_script as string[] | undefined) ?? [];

      // All full scripts must pass POSIX sh syntax check without nested-quote errors.
      const sh = SH_BIN as string;
      // GitLab runs a trace command before each YAML item, so every item must be self-contained.
      const runnerTraced = (items: string[]) =>
        items.map((item) => `: trace\n${item.trim()}`).join("\n");
      const buildSyntax = spawnSync(sh, ["-n"], {
        input: runnerTraced(buildLines),
        encoding: "utf8",
      });
      expect(buildSyntax.status, buildSyntax.stderr).toBe(0);
      const deploySyntax = spawnSync(sh, ["-n"], {
        input: runnerTraced(deployLines),
        encoding: "utf8",
      });
      expect(deploySyntax.status, deploySyntax.stderr).toBe(0);
      expect(afterLines.length).toBeGreaterThan(0);
      const afterSyntax = spawnSync(sh, ["-n"], {
        input: runnerTraced(afterLines),
        encoding: "utf8",
      });
      expect(afterSyntax.status, afterSyntax.stderr).toBe(0);
      const [db] = testServices({ postgres: true });
      const separateFile = renderWorkflow(
        gitlabPlan({ services: [{ ...db, options: { logins: "separate" } }] }),
        testContext(),
      );
      const separateParsed = jobsOf(separateFile.content);
      const separateDeploy = (separateParsed.deploy?.script as string[] | undefined) ?? [];
      const separateSyntax = spawnSync(sh, ["-n"], {
        input: runnerTraced(separateDeploy),
        encoding: "utf8",
      });
      expect(separateSyntax.status, separateSyntax.stderr).toBe(0);

      // Run the rendered build script with a stubbed `docker` that captures build-args and reads
      // secret files before cleanup_build_secrets deletes them on EXIT.
      const dir = mkdtempSync(join(tmpdir(), "opscrew-gitlab-sh-"));
      try {
        const binDir = join(dir, "bin");
        const argsLog = join(dir, "args.log");
        const secretCapture = join(dir, "secret.txt");
        const dockerStub = join(binDir, "docker");
        const sshLog = join(dir, "ssh.log");
        const mkdirRes = spawnSync(sh, ["-c", `mkdir -p "${binDir.replace(/\\/g, "/")}"`]);
        expect(mkdirRes.status).toBe(0);

        const stubScript = [
          "#!/bin/sh",
          'if [ "$1" = "login" ] || [ "$1" = "push" ]; then exit 0; fi',
          'if [ "$1" = "inspect" ]; then echo "registry.gitlab.com/acme/shop@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"; exit 0; fi',
          'if [ "$1" = "build" ]; then',
          `  : > "${argsLog.replace(/\\/g, "/")}"`,
          '  while [ "$#" -gt 0 ]; do',
          `    printf '%s\\n' "$1" >> "${argsLog.replace(/\\/g, "/")}"`,
          '    case "$1" in',
          "      id=*,src=*)",
          '        src="${1#*src=}"',
          `        cat "$src" > "${secretCapture.replace(/\\/g, "/")}"`,
          "        ;;",
          "    esac",
          "    shift",
          "  done",
          "fi",
        ].join("\n");
        writeFileSync(dockerStub, stubScript, "utf8");
        chmodSync(dockerStub, 0o755);

        const pathSep = process.platform === "win32" ? ";" : ":";
        const env = {
          ...process.env,
          PATH: `${binDir}${pathSep}${process.env.PATH ?? ""}`,
          CI_REGISTRY: "registry.gitlab.com",
          CI_REGISTRY_IMAGE: "registry.gitlab.com/acme/shop",
          CI_REGISTRY_USER: "gitlab-ci-token",
          CI_JOB_TOKEN: "job-tok",
          CI_COMMIT_SHA: "deadbeef",
          OPSCREW_BUILD_ENV: "# COMMENT_ARG=ignored\nPUBLIC_URL=https://shop.example.com/$HOME\n",
          OPSCREW_BUILD_SECRETS: "# COMMENT_SECRET=ignored\nNPM_TOKEN=tok_$HOME_$(id)_`uname`",
        };
        const run = spawnSync(sh, ["-c", buildLines.join("\n")], {
          cwd: dir,
          env,
          encoding: "utf8",
        });
        expect(run.status, run.stderr).toBe(0);
        const loggedArgs = readFileSync(argsLog, "utf8");
        expect(loggedArgs).not.toContain("COMMENT_ARG=ignored");
        expect(loggedArgs).toContain("PUBLIC_URL=https://shop.example.com/$HOME");
        expect(loggedArgs).not.toContain("COMMENT_SECRET");
        expect(loggedArgs).toContain("id=NPM_TOKEN,src=");
        // Secret value with $HOME, $(id), and backticks must be written literally (zero expansion).
        expect(readFileSync(secretCapture, "utf8")).toBe("tok_$HOME_$(id)_`uname`");

        // Invalid/path-traversing secret key must fail before writing any file.
        const badRun = spawnSync(sh, ["-c", buildLines.join("\n")], {
          cwd: dir,
          env: {
            ...env,
            OPSCREW_BUILD_SECRETS: "../escape=evil\n",
          },
          encoding: "utf8",
        });
        expect(badRun.status).not.toBe(0);
        expect(badRun.stderr).toContain("Invalid build secret name");

        // Verify cleanup_logout + trap executes docker logout via ssh on EXIT with $REGISTRY_HOST expanded.
        const logoutFunc = deployLines.find((line) => line.startsWith("cleanup_logout()"));
        const trapLine = deployLines.find((line) => line === "trap cleanup_logout EXIT");
        expect(logoutFunc).toBeDefined();
        expect(trapLine).toBeDefined();
        const logoutRun = spawnSync(
          sh,
          [
            "-c",
            [
              "set -eu",
              `ssh() { printf '%s\\n' "$*" >> "${sshLog.replace(/\\/g, "/")}"; }`,
              'SSH_OPTS="-o BatchMode=yes"',
              'DEPLOY_HOST="203.0.113.10"',
              'REGISTRY_HOST="registry.gitlab.com"',
              logoutFunc as string,
              trapLine as string,
            ].join("\n"),
          ],
          { cwd: dir, env, encoding: "utf8" },
        );
        expect(logoutRun.status, logoutRun.stderr).toBe(0);
        expect(readFileSync(sshLog, "utf8")).toContain(
          "DOCKER_CONFIG=/srv/apps/shop/.docker docker logout 'registry.gitlab.com'",
        );
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );
});

describe("GitLab CI: one pipeline per project (#126)", () => {
  const prod = () => gitlabPlan();
  const variants = (): Array<[string, DeployPlan]> => [
    ["prod", prod()],
    ["staging", inGitLabEnvironment(prod(), "staging")],
    [
      "staging on the server's runner",
      inGitLabEnvironment(prod(), "staging", { runner: "server" }),
    ],
    [
      "qa on a runner machine",
      inGitLabEnvironment(prod(), "qa", {
        runner: "host",
        runnerHost: { name: "builder", arch: "amd64" },
      }),
    ],
    ["a further app", ofGitLabApp(prod(), "docs")],
    ["a further app's staging", inGitLabEnvironment(ofGitLabApp(prod(), "docs"), "staging")],
    [
      "a preview environment",
      gitlabPlan({
        app: { ...prod().app, name: "shop-preview" },
        dns: { provider: "cloudflare", zone: "example.com", proxied: true },
        environment: {
          name: "preview",
          previews: { domain: "preview.example.com", lifetimeDays: 7 },
        },
      }),
    ],
  ];

  it("renders every variant as valid YAML at its own path, with job names no other file shares", () => {
    const seen = new Map<string, string>();
    const paths = variants().map(([what, plan]) => {
      const file = renderWorkflow(plan, testContext());
      expect(file.path, what).toBe(plan.cicd.workflowPath);
      // Each job spells out its rules: no YAML anchors or aliases.
      expect(file.content, what).not.toMatch(/: [&*]a\d+$/m);
      for (const [id] of jobEntries(file.content)) {
        // The staging variants are one environment's file rendered twice.
        if (!what.startsWith("staging on")) {
          expect(seen.get(id), `${what}: ${id}`).toBeUndefined();
        }
        seen.set(id, what);
      }
      return file.path;
    });
    expect(paths).toEqual([
      ".gitlab-ci.yml",
      ".gitlab/opscrew-deploy-staging.yml",
      ".gitlab/opscrew-deploy-staging.yml",
      ".gitlab/opscrew-deploy-qa.yml",
      ".gitlab/opscrew-deploy-docs.yml",
      ".gitlab/opscrew-deploy-docs-staging.yml",
      ".gitlab/opscrew-deploy-preview.yml",
    ]);
  });

  it(".gitlab-ci.yml declares the pipeline inputs, includes the other files and the dashboard's, and keeps the build stage", () => {
    const docs = documentsOf(renderWorkflow(prod(), testContext()).content);
    expect(docs).toHaveLength(2);
    const [header, pipeline] = docs as [
      Record<string, Record<string, unknown>>,
      Record<string, Record<string, unknown>>,
    ];
    expect(header).toEqual({
      spec: {
        inputs: {
          mode: expect.objectContaining({ options: ["deploy", "rollback"], default: "deploy" }),
          target: expect.objectContaining({ default: "" }),
          rollback_to: expect.objectContaining({
            default: "",
            regex: "^(sha256:[0-9a-f]{64})?$",
          }),
          cloud_job: expect.objectContaining({ default: "" }),
          cloud_args: expect.objectContaining({ default: "" }),
          cloud_runner: expect.objectContaining({
            default: "",
            regex: "^([A-Za-z0-9._-]{1,64})?$",
          }),
        },
      },
    });
    // Inputs, not pipeline variables: new GitLab.com projects refuse those (C3).
    expect(pipeline.variables).toEqual({
      OPSCREW_MODE: { value: "$[[ inputs.mode ]]", expand: false },
      OPSCREW_TARGET: { value: "$[[ inputs.target ]]", expand: false },
      OPSCREW_ROLLBACK_TO: { value: "$[[ inputs.rollback_to ]]", expand: false },
      OPSCREW_CLOUD_JOB: { value: "$[[ inputs.cloud_job ]]", expand: false },
      OPSCREW_CLOUD_ARGS: { value: "$[[ inputs.cloud_args ]]", expand: false },
      OPSCREW_CLOUD_RUNNER: { value: "$[[ inputs.cloud_runner ]]", expand: false },
    });
    expect(pipeline.include).toEqual([
      {
        local: ".gitlab/opscrew-deploy-*.yml",
        rules: [{ exists: [".gitlab/opscrew-deploy-*.yml"] }],
      },
      { local: ".gitlab/opscrew-cloud.yml", rules: [{ exists: [".gitlab/opscrew-cloud.yml"] }] },
    ]);
    expect(pipeline.stages).toContain("build");
    expect(pipeline.workflow).toEqual({
      rules: [
        { if: "$CI_COMMIT_BRANCH" },
        { if: "$CI_MERGE_REQUEST_IID && $CI_MERGE_REQUEST_SOURCE_PROJECT_ID == $CI_PROJECT_ID" },
      ],
    });
  });

  it("an included file holds only its jobs: no inputs, includes, variables, workflow or stages", () => {
    const docs = documentsOf(
      renderWorkflow(inGitLabEnvironment(prod(), "staging"), testContext()).content,
    );
    expect(docs).toHaveLength(1);
    expect(Object.keys(docs[0] as object)).toEqual([
      "build-staging",
      "deploy-staging",
      "verify-staging",
      "rollback-staging",
      "label-staging",
    ]);
    const parsed = docs[0] as Record<string, Record<string, unknown>>;
    expect(parsed["deploy-staging"]?.needs).toEqual([{ job: "build-staging", artifacts: true }]);
    expect(parsed["verify-staging"]?.needs).toEqual(["deploy-staging"]);
  });

  it("every job skips in a dashboard pipeline ($OPSCREW_CLOUD_JOB) before any other rule (C1)", () => {
    for (const [what, plan] of variants()) {
      for (const [id, job] of jobEntries(renderWorkflow(plan, testContext()).content)) {
        expect((job.rules as unknown[])[0], `${what}: ${id}`).toEqual({
          if: "$OPSCREW_CLOUD_JOB",
          when: "never",
        });
      }
    }
  });

  it("each environment and app deploys and rolls back in its own GitLab environment (C5)", () => {
    const names = (plan: DeployPlan) => {
      const jobs = jobsOf(renderWorkflow(plan, testContext()).content);
      return Object.entries(jobs)
        .filter(([id]) => id.startsWith("deploy") || id.startsWith("rollback"))
        .map(([, job]) => (job.environment as { name: string }).name);
    };
    expect(names(prod())).toEqual(["production", "production"]);
    expect(names(inGitLabEnvironment(prod(), "staging"))).toEqual(["staging", "staging"]);
    expect(names(inGitLabEnvironment(prod(), "staging", { secrets: "prefixed" }))).toEqual([
      "staging",
      "staging",
    ]);
    expect(names(inGitLabEnvironment(prod(), "staging", { secrets: "environment" }))).toEqual([
      "staging",
      "staging",
    ]);
    expect(names(ofGitLabApp(prod(), "docs"))).toEqual(["docs-production", "docs-production"]);
    expect(names(inGitLabEnvironment(ofGitLabApp(prod(), "docs"), "staging"))).toEqual([
      "docs-staging",
      "docs-staging",
    ]);
  });

  it("deploys only from the environment's branch, and only when the target input names it or none", () => {
    const jobs = jobsOf(
      renderWorkflow(inGitLabEnvironment(prod(), "staging"), testContext()).content,
    );
    for (const id of ["build-staging", "deploy-staging", "verify-staging"]) {
      expect(jobs[id]?.rules, id).toEqual([
        { if: "$OPSCREW_CLOUD_JOB", when: "never" },
        { if: '$OPSCREW_MODE == "rollback"', when: "never" },
        { if: '$OPSCREW_TARGET && $OPSCREW_TARGET != "staging"', when: "never" },
        { if: '$CI_COMMIT_BRANCH == "main"' },
      ]);
    }
  });

  it("rolls back only the GitLab environment its target input names, to the image rollback_to names (C8)", () => {
    const jobs = jobsOf(renderWorkflow(ofGitLabApp(prod(), "docs"), testContext()).content);
    const rollback = jobs["rollback-docs"] as Record<string, unknown>;
    expect(rollback.rules).toEqual([
      { if: "$OPSCREW_CLOUD_JOB", when: "never" },
      {
        if: '$OPSCREW_MODE == "rollback" && $OPSCREW_TARGET == "docs-production" && $CI_COMMIT_BRANCH == "main"',
      },
    ]);
    const script = (rollback.script as string[]).join("\n");
    expect(script).not.toContain("OPSCREW_ROLLBACK_IMAGE");
    expect(script).toContain('TARGET_IMAGE="${APP_IMAGE_BASE}@${OPSCREW_ROLLBACK_TO}"');
    // The deploy's own switch script, in mode rollback (no release command).
    expect(script).toContain('sh -s -- "$TARGET_IMAGE" rollback');
    expect(script).toContain('export APP_IMAGE="$1"');
  });

  it.skipIf(!SH_BIN)(
    "a rollback fails before anything changes on a bad or injected digest, the running image, or one the registry lost, and records the deployed image",
    () => {
      const sh = SH_BIN as string;
      const jobs = jobsOf(renderWorkflow(prod(), testContext()).content);
      const script = scriptOf(jobs, "rollback");
      const dir = mkdtempSync(join(tmpdir(), "opscrew-gitlab-rollback-"));
      try {
        const slash = (path: string) => path.replace(/\\/g, "/");
        const bin = join(dir, "bin");
        const log = slash(join(dir, "ssh.log"));
        spawnSync(sh, ["-c", `mkdir -p "${slash(bin)}"`]);
        const ssh = [
          "#!/bin/sh",
          `printf '%s\\n' "$*" >> "${log}"`,
          'case "$*" in',
          '  *"cat /srv/apps/shop/.start.outcome"*) printf \'%s\\n\' "$OUTCOME" ;;',
          '  *"cat /srv/apps/shop/.env"*) printf \'APP_IMAGE=%s\\n\' "$RUNNING_REF" ;;',
          '  *"docker pull"*) [ "$PULL_OK" = 1 ] || exit 1 ;;',
          "  *) cat > /dev/null ;;",
          "esac",
        ].join("\n");
        writeFileSync(join(bin, "ssh"), ssh, "utf8");
        writeFileSync(join(bin, "scp"), `#!/bin/sh\nprintf 'scp %s\\n' "$*" >> "${log}"\n`, "utf8");
        chmodSync(join(bin, "ssh"), 0o755);
        chmodSync(join(bin, "scp"), 0o755);
        const pathSep = process.platform === "win32" ? ";" : ":";
        const image = "registry.gitlab.com/acme/shop";
        const run = (o: { to: string; pullOk?: boolean; outcome?: string }) => {
          rmSync(join(dir, "ssh.log"), { force: true });
          rmSync(join(dir, "rollback.env"), { force: true });
          // From a file: a long `sh -c` argument is cut short on Windows.
          writeFileSync(join(dir, "job.sh"), script, "utf8");
          const result = spawnSync(sh, ["job.sh"], {
            cwd: dir,
            encoding: "utf8",
            env: {
              ...process.env,
              PATH: `${bin}${pathSep}${process.env.PATH ?? ""}`,
              HOME: slash(dir),
              OPSCREW_HOST: "203.0.113.10",
              OPSCREW_SSH_PRIVATE_KEY: "key",
              OPSCREW_SSH_KNOWN_HOSTS: "known",
              CI_REGISTRY: "registry.gitlab.com",
              CI_REGISTRY_IMAGE: image,
              CI_REGISTRY_USER: "gitlab-ci-token",
              CI_JOB_TOKEN: "job-tok",
              OPSCREW_ROLLBACK_TO: o.to,
              RUNNING_REF: `${image}@${RUNNING}`,
              PULL_OK: o.pullOk === false ? "0" : "1",
              OUTCOME: o.outcome ?? "finished",
            },
          });
          const calls = existsSync(join(dir, "ssh.log"))
            ? readFileSync(join(dir, "ssh.log"), "utf8")
            : "";
          return { ...result, calls };
        };

        const bad = run({ to: "latest" });
        expect(bad.status).not.toBe(0);
        expect(bad.stderr).toContain("not an image digest");
        expect(bad.calls).toBe("");

        // The whole value is checked, never line by line: a pipeline variable overrides the
        // input's regex on projects that still allow them.
        for (const to of [
          `${DIGEST}\n'; touch pwned; '`,
          `${DIGEST}\r`,
          `${DIGEST} `,
          ` ${DIGEST}`,
          `${DIGEST}b`,
          `sha256:${"B".repeat(64)}`,
        ]) {
          const injected = run({ to });
          expect(injected.status, JSON.stringify(to)).not.toBe(0);
          expect(injected.stderr).toContain("not an image digest");
          expect(injected.calls, JSON.stringify(to)).toBe("");
          expect(existsSync(join(dir, "pwned"))).toBe(false);
        }

        const same = run({ to: RUNNING });
        expect(same.status).not.toBe(0);
        expect(same.stderr).toContain(`already runs ${RUNNING}`);
        expect(same.calls).not.toContain("sh -s --");
        expect(same.calls).not.toContain("cat >");

        const lost = run({ to: DIGEST, pullOk: false });
        expect(lost.status).not.toBe(0);
        expect(lost.stderr).toContain(`keeps no image ${image}@${DIGEST}`);
        // Checked before the upload, the env files and the previous version's copy.
        expect(lost.calls).not.toContain("sh -s --");
        expect(lost.calls).not.toContain("cat >");
        expect(lost.calls).not.toContain(".env.previous");
        expect(lost.calls).not.toContain("scp ");

        const ok = run({ to: DIGEST });
        expect(ok.status, ok.stderr).toBe(0);
        expect(ok.calls).toContain(`sh -s -- ${image}@${DIGEST} rollback`);
        expect(readFileSync(join(dir, "rollback.env"), "utf8")).toBe(
          `APP_IMAGE=${image}@${DIGEST}\nPREVIOUS_IMAGE=${image}@${RUNNING}\nSWITCHED=yes\n`,
        );

        // A switch that did not finish (a move's marker holds the app) says so to the label job.
        const held = run({ to: DIGEST, outcome: `waiting ${image}@${DIGEST}` });
        expect(held.status, held.stderr).toBe(0);
        expect(readFileSync(join(dir, "rollback.env"), "utf8")).not.toContain("SWITCHED");
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  /**
   * Runs `script` with `shell` in a fresh folder whose `srv/` stands for the server's `/srv/`, with
   * stubs that log each call: `ssh`, `scp`, `cp`, `docker` (whose pull fails without `PULL_OK=1`)
   * and the `sh` the switch runs in, which consumes the script and writes `finished` to the app's
   * start outcome. Returns the run, the calls, and the dotenv `report` it wrote.
   */
  function runJob(
    shell: string,
    script: string,
    o: { app: string; report: string; env: Record<string, string>; running?: string },
  ) {
    const dir = mkdtempSync(join(tmpdir(), "opscrew-gitlab-job-"));
    const slash = (path: string) => path.replace(/\\/g, "/");
    const root = slash(dir);
    try {
      const bin = join(dir, "bin");
      const log = `${root}/calls.log`;
      const appDir = `${root}/srv/apps/${o.app}`;
      spawnSync(shell, ["-c", `mkdir -p "${slash(bin)}" "${appDir}"`]);
      if (o.running !== undefined) writeFileSync(`${appDir}/.env`, `APP_IMAGE=${o.running}\n`);
      const stub = (name: string, body: string[]) => {
        writeFileSync(
          join(bin, name),
          ["#!/bin/sh", `printf '${name} %s\\n' "$*" >> "${log}"`, ...body].join("\n"),
          "utf8",
        );
        chmodSync(join(bin, name), 0o755);
      };
      stub("ssh", [
        'case "$*" in',
        `  *"cat /srv/apps/${o.app}/.start.outcome"*) echo finished ;;`,
        `  *"cat /srv/apps/${o.app}/.env"*) printf 'APP_IMAGE=%s\\n' "$RUNNING_REF" ;;`,
        '  *"docker pull"*) [ "${PULL_OK:-}" = 1 ] || exit 1 ;;',
        "  *) cat > /dev/null ;;",
        "esac",
      ]);
      stub("scp", []);
      // The uploaded files aren't there, unlike the running version's `.env`.
      stub("cp", ['case "$1" in .env) exec /bin/cp "$@" ;; esac']);
      stub("docker", [
        'case "$1" in pull) [ "${PULL_OK:-}" = 1 ] || exit 1 ;; esac',
        "cat > /dev/null",
      ]);
      stub("sh", ["cat > /dev/null", `echo finished > "${appDir}/.start.outcome"`]);
      writeFileSync(join(dir, "job.sh"), script.replaceAll("/srv/", `${root}/srv/`), "utf8");
      const pathSep = process.platform === "win32" ? ";" : ":";
      const result = spawnSync(shell, ["job.sh"], {
        cwd: dir,
        encoding: "utf8",
        env: {
          ...process.env,
          PATH: `${bin}${pathSep}${process.env.PATH ?? ""}`,
          HOME: root,
          CI_REGISTRY: "registry.gitlab.com",
          CI_REGISTRY_IMAGE: "registry.gitlab.com/acme/shop",
          CI_REGISTRY_USER: "gitlab-ci-token",
          CI_JOB_TOKEN: "job-tok",
          OPSCREW_HOST: "203.0.113.10",
          OPSCREW_STAGING_HOST: "203.0.113.10",
          OPSCREW_SSH_PRIVATE_KEY: "key",
          OPSCREW_STAGING_SSH_PRIVATE_KEY: "key",
          OPSCREW_SSH_KNOWN_HOSTS: "known",
          OPSCREW_STAGING_SSH_KNOWN_HOSTS: "known",
          RUNNING_REF: o.running ?? "",
          ...o.env,
        },
      });
      const read = (path: string) => (existsSync(path) ? readFileSync(path, "utf8") : "");
      return {
        ...result,
        calls: read(log),
        report: read(join(dir, o.report)),
        pwned: existsSync(join(dir, "pwned")) || existsSync(`${appDir}/pwned`),
      };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  const image = "registry.gitlab.com/acme/shop";
  const shells = [
    ["sh", SH_BIN],
    ["bash", BASH_BIN],
  ].filter((entry): entry is [string, string] => entry[1] !== undefined);

  it.skipIf(shells.length === 0)(
    "runs the server runner's deploy and rollback to the end under sh and bash",
    () => {
      const plan = inGitLabEnvironment(prod(), "staging", { runner: "server" });
      const jobs = jobsOf(renderWorkflow(plan, testContext()).content);
      for (const [name, shell] of shells) {
        const deploy = runJob(shell, scriptOf(jobs, "deploy-staging"), {
          app: "shop-staging",
          report: "deploy.env",
          running: `${image}@${RUNNING}`,
          env: { APP_IMAGE: `${image}@${DIGEST}` },
        });
        expect(deploy.status, `${name}: ${deploy.stderr}`).toBe(0);
        expect(deploy.calls, name).toContain(`sh -s -- ${image}@${DIGEST}`);
        expect(deploy.report, name).toBe(`PREVIOUS_IMAGE=${image}@${RUNNING}\nSWITCHED=yes\n`);

        const rollback = runJob(shell, scriptOf(jobs, "rollback-staging"), {
          app: "shop-staging",
          report: "rollback.env",
          running: `${image}@${RUNNING}`,
          env: { OPSCREW_ROLLBACK_TO: DIGEST, PULL_OK: "1" },
        });
        expect(rollback.status, `${name}: ${rollback.stderr}`).toBe(0);
        expect(rollback.calls, name).toContain(`sh -s -- ${image}@${DIGEST} rollback`);
        expect(rollback.report, name).toBe(
          `APP_IMAGE=${image}@${DIGEST}\nPREVIOUS_IMAGE=${image}@${RUNNING}\nSWITCHED=yes\n`,
        );
      }
    },
  );

  it.skipIf(shells.length === 0)(
    "refuses values a pipeline variable could forge before they reach the server's shell",
    () => {
      const payload = "'; touch pwned; '";
      const variants: Array<[string, DeployPlan, string, string]> = [
        ["SSH", prod(), "deploy", "shop"],
        [
          "the server's runner",
          inGitLabEnvironment(prod(), "staging", { runner: "server" }),
          "deploy-staging",
          "shop-staging",
        ],
      ];
      for (const [name, shell] of shells) {
        for (const [where, plan, id, app] of variants) {
          const script = scriptOf(jobsOf(renderWorkflow(plan, testContext()).content), id);
          const forged: Array<Record<string, string>> = [
            { APP_IMAGE: `${image}@${DIGEST}${payload}` },
            { APP_IMAGE: `${image}@${DIGEST}\n${payload}` },
            { APP_IMAGE: `${image}:latest` },
            { APP_IMAGE: `registry.example.com/other@${DIGEST}` },
            { APP_IMAGE: `${image}@${DIGEST}`, CI_REGISTRY_USER: `gitlab-ci-token${payload}` },
            { APP_IMAGE: `${image}@${DIGEST}`, CI_REGISTRY: `registry.gitlab.com${payload}` },
            { APP_IMAGE: `${image}@${DIGEST}`, CI_REGISTRY_IMAGE: `${image}${payload}` },
            ...(where === "SSH"
              ? [{ APP_IMAGE: `${image}@${DIGEST}`, OPSCREW_HOST: "-oProxyCommand=touch pwned" }]
              : []),
          ];
          for (const env of forged) {
            const run = runJob(shell, script, { app, report: "deploy.env", env });
            const what = `${name}, ${where}: ${JSON.stringify(env)}`;
            expect(run.status, what).not.toBe(0);
            expect(run.stderr, what).toContain("so nothing changed");
            expect(run.calls, what).not.toContain("sh -s --");
            expect(run.calls, what).not.toContain("docker login");
            expect(run.pwned, what).toBe(false);
          }
        }
      }
    },
  );

  it.skipIf(!SH_BIN)(
    "labels the image only when the deploy's switch finished on the server",
    () => {
      const sh = SH_BIN as string;
      const jobs = jobsOf(renderWorkflow(prod(), testContext()).content);
      // The deploy records whether its switch finished, as the rollback does.
      expect(scriptOf(jobs, "deploy")).toContain(
        "if [ \"$OUTCOME\" = finished ]; then printf 'SWITCHED=yes\\n' >> deploy.env; fi",
      );
      const script = scriptOf(jobs, "label");
      const dir = mkdtempSync(join(tmpdir(), "opscrew-gitlab-label-"));
      try {
        const slash = (path: string) => path.replace(/\\/g, "/");
        const bin = join(dir, "bin");
        const log = slash(join(dir, "docker.log"));
        spawnSync(sh, ["-c", `mkdir -p "${slash(bin)}"`]);
        writeFileSync(
          join(bin, "docker"),
          `#!/bin/sh\nprintf '%s\\n' "$*" >> "${log}"\ncat > /dev/null\n`,
          "utf8",
        );
        chmodSync(join(bin, "docker"), 0o755);
        const pathSep = process.platform === "win32" ? ";" : ":";
        const image = "registry.gitlab.com/acme/shop";
        const run = (switched: string | undefined) => {
          rmSync(join(dir, "docker.log"), { force: true });
          // From a file: a long `sh -c` argument is cut short on Windows.
          writeFileSync(join(dir, "job.sh"), script, "utf8");
          const result = spawnSync(sh, ["job.sh"], {
            cwd: dir,
            encoding: "utf8",
            env: {
              ...process.env,
              PATH: `${bin}${pathSep}${process.env.PATH ?? ""}`,
              CI_REGISTRY: "registry.gitlab.com",
              CI_REGISTRY_IMAGE: image,
              CI_REGISTRY_USER: "gitlab-ci-token",
              CI_JOB_TOKEN: "job-tok",
              APP_IMAGE: `${image}@${DIGEST}`,
              PREVIOUS_IMAGE: `${image}@${RUNNING}`,
              ...(switched === undefined ? {} : { SWITCHED: switched }),
            },
          });
          const calls = existsSync(join(dir, "docker.log"))
            ? readFileSync(join(dir, "docker.log"), "utf8")
            : "";
          return { ...result, calls };
        };
        const held = run(undefined);
        expect(held.status, held.stderr).toBe(0);
        expect(held.stdout).toContain("did not switch");
        expect(held.calls).toBe("");

        const done = run("yes");
        expect(done.status, done.stderr).toBe(0);
        expect(done.calls).toContain(
          `buildx imagetools create --tag ${image}:opscrew-prod ${image}@${DIGEST}`,
        );
        expect(done.calls).toContain(
          `buildx imagetools create --tag ${image}:opscrew-prod-previous ${image}@${RUNNING}`,
        );
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  it("tags each environment's commit build and labels the image it runs opscrew-<env>, as on GHCR (C7)", () => {
    const prodJobs = jobsOf(renderWorkflow(prod(), testContext()).content);
    const prodBuild = scriptOf(prodJobs, "build");
    expect(prodBuild).toContain('docker push "${APP_IMAGE_BASE}:$CI_COMMIT_SHA"');
    const prodLabel = scriptOf(prodJobs, "label");
    expect(prodLabel).toContain(
      'docker buildx imagetools create --tag "$APP_IMAGE_BASE:opscrew-prod" "$APP_IMAGE"',
    );
    expect(prodLabel).toContain(
      'docker buildx imagetools create --tag "$APP_IMAGE_BASE:opscrew-prod-previous" "$PREVIOUS_IMAGE"',
    );
    expect(prodJobs.label?.needs).toEqual([
      { job: "build", artifacts: true, optional: true },
      { job: "deploy", artifacts: true, optional: true },
      { job: "rollback", artifacts: true, optional: true },
    ]);
    expect(prodJobs.deploy?.artifacts).toEqual({ reports: { dotenv: "deploy.env" } });
    expect(prodJobs.rollback?.artifacts).toEqual({ reports: { dotenv: "rollback.env" } });
    // After a deploy and after a rollback.
    expect(prodJobs.label?.rules).toEqual([
      { if: "$OPSCREW_CLOUD_JOB", when: "never" },
      {
        if: '$OPSCREW_MODE == "rollback" && $OPSCREW_TARGET == "production" && $CI_COMMIT_BRANCH == "main"',
      },
      { if: '$OPSCREW_MODE == "rollback"', when: "never" },
      { if: '$OPSCREW_TARGET && $OPSCREW_TARGET != "production"', when: "never" },
      { if: '$CI_COMMIT_BRANCH == "main"' },
    ]);

    const staging = jobsOf(
      renderWorkflow(inGitLabEnvironment(prod(), "staging"), testContext()).content,
    );
    const stagingBuild = scriptOf(staging, "build-staging");
    expect(stagingBuild).toContain('docker push "${APP_IMAGE_BASE}:$CI_COMMIT_SHA-staging"');
    expect(scriptOf(staging, "label-staging")).toContain(
      '--tag "$APP_IMAGE_BASE:opscrew-staging" "$APP_IMAGE"',
    );
  });

  it.skipIf(!SH_BIN)(
    "every job's script passes POSIX sh -n, item by item as GitLab runs them",
    () => {
      const sh = SH_BIN as string;
      for (const [what, plan] of variants()) {
        for (const [id, job] of jobEntries(renderWorkflow(plan, testContext()).content)) {
          const items = [
            ...((job.before_script as string[] | undefined) ?? []),
            ...(job.script as string[]),
          ];
          const syntax = spawnSync(sh, ["-n"], {
            input: items.map((item) => `: trace\n${item.trim()}`).join("\n"),
            encoding: "utf8",
          });
          expect(syntax.status, `${what}: ${id}: ${syntax.stderr}`).toBe(0);
        }
      }
    },
  );
});

describe("GitLab with a PostgreSQL standby (057)", () => {
  // GitLab's pipeline deploys the app's server only, so a plan with extra servers (where a primary
  // or its standby runs) is refused (059's close); a replica needs GitHub Actions there.
  it("refuses a split plan, standby or not", () => {
    const plan = splitPlan();
    for (const replica of [undefined, { server: "app" }]) {
      expect(() =>
        DeployPlanSchema.parse({
          ...plan,
          cicd: {
            ...plan.cicd,
            provider: "gitlab-ci",
            registry: "gitlab-registry",
            workflowPath: undefined,
          },
          services: plan.services.map((s) => (s.name === "db" && replica ? { ...s, replica } : s)),
        }),
      ).toThrow(/servers/);
    }
  });
});
