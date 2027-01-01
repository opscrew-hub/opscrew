// biome-ignore-all lint/suspicious/noTemplateCurlyInString: bash and GitHub Actions syntax, not JavaScript templates.
// A variable marked `buildSecret: true` (083 T8314), as a PHP app's Composer credentials
// (`COMPOSER_AUTH`): every pipeline that builds the image passes it as a BuildKit secret from the
// pipeline's own secret store, never as a build argument. A rendered file doesn't name it either,
// but for Railpack's, which needs the name to plan the build.
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { findExecutable } from "@opscrew/core";
import { fakeSecret } from "@opscrew/core/testing";
import { type DeployPlan, DeployPlanSchema, type ImageBuilder } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { testContext, testPlan } from "../__fixtures__/plans";
import { isBuildValue } from "../docker";
import { ACTIONS } from "../pins";
import { portainerTestPlan } from "../portainer-target/__fixtures__/plans";
import { previewPlan } from "../previews/__fixtures__/plans";
import { serverPlan } from "./__fixtures__/plans";
import { RAILPACK_NAME_ONLY } from "./build";
import { DEPLOY_SECRETS, deploySecretName, renderWorkflow } from "./index";
import { dockerBuildLines } from "./pipeline-shell";
import { renderPreviewWorkflow } from "./preview";

const SH_BIN = findExecutable("sh");
const ctx = testContext();

const COMPOSER_AUTH = { name: "COMPOSER_AUTH", secret: true, source: "user", buildSecret: true };
/** Composer's credentials as the user stores them: one line of JSON, with a fake token. */
const token = fakeSecret("github-token");
const value = JSON.stringify({
  "http-basic": { "repo.example.com": { username: "token", password: token } },
  "github-oauth": { "github.com": token },
});

/** `plan` built by `builder` as a PHP app, with (`marked`) or without the Composer credentials. */
function phpPlan(plan: DeployPlan, builder: ImageBuilder, marked: boolean): DeployPlan {
  return DeployPlanSchema.parse({
    ...plan,
    app: {
      ...plan.app,
      build: {
        builder,
        chosen: "auto",
        reason: "The test chose it.",
        runtime: { language: "php", version: "8.4" },
        probe: builder === "own-dockerfile" ? "none" : "php",
        ...(builder === "generated-dockerfile" ? { phpRuntime: "php-fpm" } : {}),
      },
      env: [...plan.app.env, ...(marked ? [COMPOSER_AUTH] : [])],
    },
  });
}

type Step = {
  id?: string;
  uses?: string;
  run?: string;
  env?: Record<string, string>;
  with?: Record<string, string | boolean>;
};
const buildPush = ACTIONS.buildPush.split(" #")[0];
/** The `build-push-action` steps of the rendered workflow's build job. */
const builds = (content: string): Step[] =>
  (parse(content).jobs.build.steps as Step[]).filter((step) => step.uses === buildPush);

it("counts a variable marked as a build secret among the build's values, not the app's", () => {
  expect(isBuildValue({ name: "COMPOSER_AUTH", buildSecret: true })).toBe(true);
  expect(isBuildValue({ name: "COMPOSER_AUTH", buildSecret: false })).toBe(false);
  expect(isBuildValue({ name: "COMPOSER_AUTH" })).toBe(false);
});

describe("GitHub Actions: the build job of a plan with Composer's credentials", () => {
  const targets: [string, DeployPlan, (plan: DeployPlan) => string][] = [
    ["a server", serverPlan(), (plan) => renderWorkflow(plan, ctx).content],
    ["a Portainer", portainerTestPlan({ env: [] }), (plan) => renderWorkflow(plan, ctx).content],
    ["a preview", previewPlan(), (plan) => renderPreviewWorkflow(plan, ctx).content],
  ];
  const cases = targets.flatMap(([target, plan, render]) =>
    (["generated-dockerfile", "own-dockerfile", "railpack"] as const).map(
      (builder) => [target, builder, plan, render] as const,
    ),
  );

  it.each(cases)(
    "%s, %s: mounts it from the Actions secret, never as a build argument",
    (_target, builder, base, render) => {
      const plan = phpPlan(base, builder, true);
      const content = render(plan);
      const secrets = `\${{ secrets.${deploySecretName(plan, DEPLOY_SECRETS.buildSecrets)} }}`;
      const first = builds(content)[0];
      // The first build is the app's own; a seal build after it reads no build value.
      expect(String(first?.with?.secrets)).toContain(secrets);
      for (const step of builds(content)) {
        expect(String(step.with?.["build-args"] ?? "")).not.toContain(secrets);
      }
      const without = render(phpPlan(base, builder, false));
      if (builder !== "railpack") {
        // The name and the value live in the Actions secret only: the file names neither.
        expect(content).not.toContain("COMPOSER_AUTH");
        // A plan without it renders the same bytes, and so the same as before.
        expect(content).toBe(without);
        return;
      }
      // Railpack drops a name without a value, so it gets a text in its place; the rest is the same.
      expect(without).not.toContain(RAILPACK_NAME_ONLY);
      const prepare = ({ id }: Step) => id === "prepare";
      const [changed, before] = [parse(content), parse(without)];
      const script = (changed.jobs.build.steps as Step[]).find(prepare)?.run ?? "";
      expect(script).toContain(`"\${line%%=*}=${RAILPACK_NAME_ONLY}"`);
      expect(script).toContain("for name in COMPOSER_AUTH; do");
      for (const { jobs } of [changed, before]) {
        for (const step of (jobs.build.steps as Step[]).filter(prepare)) step.run = "";
      }
      expect(changed).toEqual(before);
    },
  );

  it("gives the Dockerfile's build the value as its secret, and no other step sees it", () => {
    const plan = phpPlan(serverPlan(), "generated-dockerfile", true);
    const stored: Record<string, string> = {
      [DEPLOY_SECRETS.buildEnv]: "\n",
      [DEPLOY_SECRETS.buildSecrets]: `COMPOSER_AUTH=${value}\n`,
    };
    const content = renderWorkflow(plan, ctx).content;
    expect(content).not.toContain(token);
    // What the runner hands each step once it fills in the secrets.
    const fill = (text: string) =>
      text.replace(/\$\{\{ secrets\.(\w+) \}\}/g, (_, name: string) => stored[name] ?? "");
    const steps = (parse(content).jobs.build.steps as Step[]).map((step) => ({
      id: step.id,
      run: step.run ?? "",
      env: Object.values(step.env ?? {}).map(fill),
      args: fill(String(step.with?.["build-args"] ?? "")),
      secrets: fill(String(step.with?.secrets ?? "")),
    }));
    expect(steps.find((step) => step.id === "push")?.secrets).toBe(`COMPOSER_AUTH=${value}\n`);
    for (const step of steps) {
      expect(step.args).not.toContain("COMPOSER_AUTH");
      expect(step.args).not.toContain(token);
      expect(step.run).not.toContain(token);
      expect(step.env.join("\n")).not.toContain(token);
      if (step.id !== "push") expect(step.secrets).not.toContain(token);
    }
  });
});

describe("GitLab CI, Azure Pipelines and Bitbucket Pipelines: the build of a plan with Composer's credentials", () => {
  const base = testPlan({ domain: "shop.example.com" });
  const platforms: [string, Record<string, unknown>][] = [
    ["gitlab-ci", { provider: "gitlab-ci", registry: "gitlab-registry", workflowPath: undefined }],
    [
      "azure-pipelines",
      {
        provider: "azure-pipelines",
        registry: "acr",
        registryHost: "acmeshop.azurecr.io",
        workflowPath: undefined,
      },
    ],
    [
      "bitbucket-pipelines",
      { provider: "bitbucket-pipelines", registry: "bitbucket-packages", workflowPath: undefined },
    ],
  ];
  const on = (cicd: Record<string, unknown>, marked: boolean) =>
    phpPlan(
      DeployPlanSchema.parse({ ...base, cicd: { ...base.cicd, ...cicd } }),
      "generated-dockerfile",
      marked,
    );

  it.each(platforms)(
    "%s: mounts it from the pipeline's secret variable, never as a build argument",
    (_platform, cicd) => {
      const plan = on(cicd, true);
      const content = renderWorkflow(plan, ctx).content;
      const variable = deploySecretName(plan, DEPLOY_SECRETS.buildSecrets);
      expect(content).toContain(variable);
      expect(content).toContain('--secret "id=$secret_key,src=$BUILD_SECRETS_DIR/$secret_key"');
      expect(content).not.toContain("COMPOSER_AUTH");
      expect(content).toBe(renderWorkflow(on(cicd, false), ctx).content);
    },
  );

  /**
   * Runs the rendered build script with a `docker` that records its arguments and what the
   * secret's file holds during the build, then ends with `exit`; `left` is what the script left in
   * its temp folder.
   */
  function runBuild(exit: number) {
    const plan = on(platforms[0]?.[1] ?? {}, true);
    const [script] = dockerBuildLines(plan, "registry.example.com/acme/shop:test", true);
    const dir = mkdtempSync(join(tmpdir(), "opscrew-build-secret-"));
    const posix = (path: string) => path.replace(/\\/g, "/");
    try {
      const bin = join(dir, "bin");
      const context = join(dir, "repo");
      const temp = join(dir, "tmp");
      for (const folder of [bin, context, temp]) mkdirSync(folder);
      const argsLog = join(dir, "args.log");
      const seen = join(dir, "seen.txt");
      const where = join(dir, "where.txt");
      writeFileSync(
        join(bin, "docker"),
        [
          "#!/bin/sh",
          `: > "${posix(argsLog)}"`,
          'for arg in "$@"; do',
          `  printf '%s\\n' "$arg" >> "${posix(argsLog)}"`,
          '  case "$arg" in',
          "    id=COMPOSER_AUTH,src=*)",
          '      src="${arg#*src=}"',
          `      cat "$src" > "${posix(seen)}"`,
          `      case "$src" in "$PWD"/*) echo inside ;; *) echo outside ;; esac > "${posix(where)}"`,
          "      ;;",
          "  esac",
          "done",
          `exit ${exit}`,
        ].join("\n"),
        "utf8",
      );
      chmodSync(join(bin, "docker"), 0o755);
      const run = spawnSync(SH_BIN as string, ["-c", script as string], {
        cwd: context,
        env: {
          ...process.env,
          PATH: `${bin}${process.platform === "win32" ? ";" : ":"}${process.env.PATH ?? ""}`,
          TMPDIR: posix(temp),
          [deploySecretName(plan, DEPLOY_SECRETS.buildEnv)]: "",
          [deploySecretName(plan, DEPLOY_SECRETS.buildSecrets)]: `COMPOSER_AUTH=${value}\n`,
        },
        encoding: "utf8",
      });
      return {
        status: run.status,
        output: `${run.stdout}${run.stderr}`,
        seen: readFileSync(seen, "utf8"),
        where: readFileSync(where, "utf8").trim(),
        args: readFileSync(argsLog, "utf8").split("\n"),
        left: readdirSync(temp),
      };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  it.skipIf(!SH_BIN)(
    "the build script hands docker the value in a file outside the build context, removed afterwards, and prints nothing of it",
    () => {
      const build = runBuild(0);
      expect(build.status, build.output).toBe(0);
      // The whole JSON, quotes and all, reached the build as the secret's file.
      expect(build.seen).toBe(value);
      const mount = build.args.find((arg) => arg.startsWith("id=COMPOSER_AUTH,src="));
      expect(mount).toBeDefined();
      expect(build.args[build.args.indexOf(mount as string) - 1]).toBe("--secret");
      expect(build.args).not.toContain("--build-arg");
      expect(build.args.join("\n")).not.toContain(token);
      expect(build.output).not.toContain(token);
      // The file was outside the build context, and its folder is gone once the script ends.
      expect(build.where).toBe("outside");
      expect(build.left).toEqual([]);
    },
  );

  it.skipIf(!SH_BIN)(
    "a build that fails leaves no file of the value behind either, and prints nothing of it",
    () => {
      const build = runBuild(1);
      expect(build.status).toBe(1);
      // The build had the secret's file, and the script's exit removed its folder all the same.
      expect(build.seen).toBe(value);
      expect(build.left).toEqual([]);
      expect(build.output).not.toContain(token);
    },
  );
});
