// biome-ignore-all lint/suspicious/noTemplateCurlyInString: bash and GitHub Actions syntax, not JavaScript templates.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fakeSecret } from "@opscrew/core/testing";
import {
  type DeployPlan,
  DeployPlanSchema,
  type ImageBuilder,
  type RuntimeLanguage,
} from "@opscrew/plan-schema";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parse } from "yaml";
import { testContext, testPlan } from "../__fixtures__/plans";
import { withServices } from "../catalog/__fixtures__/plans";
import { ACTIONS, IMAGES, type PinArch, TOOLS, toolDownloadUrl } from "../pins";
import {
  jobYaml,
  NIGHTLY,
  plainPhp,
  serverPlan,
  withBuild,
  withFiles,
  withPlan,
  withProcesses,
  withSqlite,
} from "./__fixtures__/plans";
import { RAILPACK_NAME_ONLY } from "./build";
import { DEPLOY_SECRETS, renderWorkflow } from "./index";

type Step = {
  id?: string;
  name?: string;
  uses?: string;
  run?: string;
  env?: Record<string, string>;
  with?: Record<string, string | boolean>;
};
type BuildJob = {
  "runs-on": string;
  permissions: Record<string, string>;
  outputs: Record<string, string>;
  steps: Step[];
};

const ctx = testContext();
const BUILDERS: readonly ImageBuilder[] = [
  "generated-dockerfile",
  "own-dockerfile",
  "buildpacks",
  "railpack",
];

function rendered(plan: DeployPlan): string {
  return renderWorkflow(plan, ctx).content;
}
function buildJob(plan: DeployPlan): BuildJob {
  return parse(rendered(plan)).jobs.build;
}
function planFor(builder: ImageBuilder, language: RuntimeLanguage = "go"): DeployPlan {
  return withBuild(serverPlan(), builder, { language });
}
/** {@link serverPlan} with no service, on a hosted Supabase. */
const noServices = () => testPlan({ domain: "shop.example.com", postgres: false });
const step = (job: BuildJob, id: string) => job.steps.find((s) => s.id === id || s.name === id);
/** `owner/name@<sha>` of a pin in ACTIONS (without the ` # vX` comment). */
const action = (key: keyof typeof ACTIONS) => ACTIONS[key].split(" #")[0];

describe("the build job", () => {
  it.each(BUILDERS)("matches the snapshot for %s", (builder) => {
    const plan = planFor(builder, builder === "railpack" ? "ruby" : "go");
    expect(jobYaml(rendered(plan), "build")).toMatchSnapshot();
  });

  it("builds as before with a Dockerfile when the plan has no builder yet", () => {
    const plain = buildJob(serverPlan());
    expect(plain).toEqual(buildJob(planFor("own-dockerfile")));
    expect(plain).toEqual(buildJob(planFor("generated-dockerfile")));
  });

  it.each(BUILDERS)(
    "%s: provenance without the GitHub event payload, from a job that checks out the code",
    (builder) => {
      const job = buildJob(planFor(builder));
      expect(job.steps[0]?.uses).toBe(action("checkout"));
      const buildx = job.steps.find((s) => s.uses === action("setupBuildx"));
      expect(buildx?.with?.["driver-opts"]).toBe("provenance-add-gha=false");
      const push = step(job, "push");
      expect(push?.uses).toBe(action("buildPush"));
      expect(job.steps.indexOf(buildx as Step)).toBeLessThan(job.steps.indexOf(push as Step));
    },
  );

  it.each(BUILDERS)(
    "%s: the final image has a mode=max provenance, an SBOM and the GHA cache",
    (builder) => {
      const push = step(buildJob(planFor(builder)), "push");
      expect(push?.with).toMatchObject({
        push: true,
        tags: "${{ steps.image.outputs.image }}",
        provenance: "mode=max",
        sbom: true,
      });
      expect(push?.with?.["cache-from"]).toMatch(/^type=gha\b/);
      expect(push?.with?.["cache-to"]).toMatch(/^type=gha,mode=(max|min)\b/);
    },
  );

  it.each(BUILDERS)("%s: the deploy gets the final index digest", (builder) => {
    const job = buildJob(planFor(builder));
    expect(job.outputs).toEqual({
      image: "${{ steps.final.outputs.ref }}",
      tag: "${{ steps.image.outputs.image }}",
    });
    const final = step(job, "final");
    expect(final?.env).toEqual({
      NAME: "${{ steps.image.outputs.name }}",
      DIGEST: "${{ steps.push.outputs.digest }}",
    });
    expect(final?.run).toContain('ref="$NAME@$DIGEST"');
    expect(final?.run).toContain("@sha256:[0-9a-f]{64}$");
    expect(final?.run).toContain('echo "ref=$ref" >> "$GITHUB_OUTPUT"');
    const deploy = parse(rendered(planFor(builder))).jobs.deploy.steps as Step[];
    // The build's, or in a rollback dispatch, which skips the build, the verify job's.
    expect(deploy.find((s) => s.id === "start")?.env?.IMAGE).toBe(
      "${{ needs.build.outputs.image || needs.verify.outputs.image }}",
    );
  });

  it.each(BUILDERS)("%s: Trivy scans the final digest after the registry logout", (builder) => {
    const job = buildJob(planFor(builder));
    const scan = job.steps.find((s) => s.name?.startsWith("Scan"));
    expect(job.steps.indexOf(scan as Step)).toBe(job.steps.length - 1);
    expect(scan?.env?.IMAGE).toBe("${{ steps.final.outputs.ref }}");
    const script = scan?.run ?? "";
    const at = (text: string) => script.indexOf(text);
    expect(at('docker pull --quiet "$IMAGE"')).toBeGreaterThan(-1);
    expect(at('docker pull --quiet "$IMAGE"')).toBeLessThan(at("docker logout ghcr.io"));
    expect(at("docker logout ghcr.io")).toBeLessThan(at(IMAGES.trivy.ref));
    expect(script).toContain("--exit-code 0");
    // A scan that cannot run (Trivy's database out of reach) warns; the deploy goes on.
    expect(script).toContain(`elif ! docker run --rm`);
    expect(at("::warning::The image scan (Trivy) could not run")).toBeGreaterThan(
      at(IMAGES.trivy.ref),
    );
    const off = buildJob({
      ...planFor(builder),
      security: { ...serverPlan().security, imageScan: false },
    });
    expect(off.steps.some((s) => s.name?.startsWith("Scan"))).toBe(false);
  });

  it("takes every action, image and tool from pins.ts", () => {
    const pinned = new Set(Object.keys(ACTIONS).map((k) => action(k as keyof typeof ACTIONS)));
    for (const builder of BUILDERS) {
      const content = rendered(planFor(builder));
      const doc = parse(content);
      for (const j of Object.values<{ steps: Step[] }>(doc.jobs)) {
        for (const s of j.steps) if (s.uses) expect(pinned).toContain(s.uses);
      }
      for (const line of content.split("\n").filter((l) => /\buses: /.test(l))) {
        expect(Object.values(ACTIONS).some((pin) => line.endsWith(`uses: ${pin}`))).toBe(true);
      }
    }
    const buildpacks = rendered(planFor("buildpacks"));
    expect(buildpacks).toContain(`--builder ${IMAGES.paketoBuilder.ref}`);
    expect(buildpacks).toContain(`--run-image ${IMAGES.paketoRun.ref}`);
    expect(buildpacks).toContain(TOOLS.pack.sha256.amd64);
    const railpack = rendered(planFor("railpack"));
    expect(railpack).toContain(`BUILDKIT_SYNTAX=${IMAGES.railpackFrontend.ref}`);
    expect(railpack).toContain(TOOLS.railpack.sha256.amd64);
  });

  it("builds a Dockerfile with the plan's context and file", () => {
    const plan = planFor("own-dockerfile");
    const custom = {
      ...plan,
      app: { ...plan.app, buildContext: "apps/web", dockerfile: "apps/web/Dockerfile.prod" },
    };
    const push = step(buildJob(custom), "push");
    expect(push?.name).toBe("Build and push the image");
    expect(push?.with).toMatchObject({
      context: "apps/web",
      file: "apps/web/Dockerfile.prod",
      "cache-from": "type=gha",
      "cache-to": "type=gha,mode=max",
    });
  });
});

describe("an own Dockerfile with cron jobs", () => {
  const cron = withProcesses(planFor("own-dockerfile"), { cron: [NIGHTLY] });

  it("matches the snapshot", () => {
    expect(jobYaml(rendered(cron), "build")).toMatchSnapshot();
  });

  it("builds build-<sha> from the Dockerfile with its build values, then seals it", () => {
    const job = buildJob(cron);
    const names = job.steps.map((s) => s.id ?? s.name);
    expect(names.indexOf("own")).toBeLessThan(names.indexOf("Write the seal Dockerfile"));
    expect(names.indexOf("Write the seal Dockerfile")).toBeLessThan(names.indexOf("push"));
    const own = step(job, "own");
    expect(own?.uses).toBe(action("buildPush"));
    expect(own?.with).toEqual({
      context: ".",
      file: "Dockerfile",
      "build-args": `\${{ secrets.${DEPLOY_SECRETS.buildEnv} }}`,
      secrets: `\${{ secrets.${DEPLOY_SECRETS.buildSecrets} }}`,
      push: true,
      tags: "${{ steps.image.outputs.name }}:build-${{ github.sha }}",
      provenance: false,
      "cache-from": "type=gha",
      "cache-to": "type=gha,mode=max",
    });
    expect(step(job, "push")?.name).toBe("Seal and push the image");
    expect(step(job, "Write the seal Dockerfile")?.env?.BASE).toContain(
      "${{ steps.own.outputs.digest }}",
    );
  });

  it("deletes the intermediate image after the deploy, as for Buildpacks and Railpack", () => {
    const keepAll = (p: DeployPlan) => withPlan(p, { imageRetention: { enabled: false } });
    const prune = (p: DeployPlan) => parse(rendered(keepAll(p))).jobs.prune;
    expect(prune(cron)?.steps[0]?.name).toBe("Delete intermediate and old pull request images");
    // Without a seal there is no intermediate, but the job still deletes old pull request images.
    expect(prune(planFor("own-dockerfile"))?.steps[0]?.name).toBe(
      "Delete intermediate and old pull request images",
    );
  });

  it("builds as before when no cron job is enabled", () => {
    const off = withProcesses(planFor("own-dockerfile"), {
      cron: [{ ...NIGHTLY, enabled: false }],
    });
    expect(buildJob(off)).toEqual(buildJob(planFor("own-dockerfile")));
    // OpsCrew's own Dockerfile gets supercronic in its runtime stage instead of a seal.
    const generated = withProcesses(planFor("generated-dockerfile"), { cron: [NIGHTLY] });
    expect(buildJob(generated)).toEqual(buildJob(planFor("generated-dockerfile")));
  });
});

describe("the workflow's GitHub token for an own Dockerfile (app.build.githubToken)", () => {
  const withToken = (plan: DeployPlan) =>
    DeployPlanSchema.parse({
      ...plan,
      app: { ...plan.app, build: { ...plan.app.build, githubToken: true } },
    });
  const secrets = `\${{ secrets.${DEPLOY_SECRETS.buildSecrets} }}`;
  const mounts = `${secrets}\nGITHUB_TOKEN=\${{ github.token }}\n`;
  const own = planFor("own-dockerfile");
  const cron = withProcesses(own, { cron: [NIGHTLY] });

  it("adds it to the Dockerfile's build as a secret mount, never as a build argument", () => {
    const job = buildJob(withToken(own));
    const push = step(job, "push");
    expect(push?.with?.secrets).toBe(mounts);
    expect(push?.with?.["build-args"]).toBe(`\${{ secrets.${DEPLOY_SECRETS.buildEnv} }}`);
    expect(job.permissions).toEqual(buildJob(own).permissions);
    // build-push-action reads `secrets` as one `id=value` per line and skips empty ones, so the
    // secret's own lines and the token's come through as separate mounts.
    const token = fakeSecret("github-token");
    const value = `NPM_TOKEN=${token}\nSENTRY_AUTH_TOKEN=${token}\n`;
    const lines = String(push?.with?.secrets)
      .replace(secrets, value)
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line !== "");
    expect(lines).toEqual([
      `NPM_TOKEN=${token}`,
      `SENTRY_AUTH_TOKEN=${token}`,
      "GITHUB_TOKEN=${{ github.token }}",
    ]);
  });

  it("adds it to the build from the Dockerfile, not to the seal build", () => {
    const job = buildJob(withToken(cron));
    expect(step(job, "own")?.with?.secrets).toBe(mounts);
    expect(String(step(job, "own")?.with?.["build-args"])).not.toContain("GITHUB_TOKEN");
    expect(step(job, "push")?.name).toBe("Seal and push the image");
    expect(step(job, "push")?.with).not.toHaveProperty("secrets");
    expect(jobYaml(rendered(withToken(cron)), "build").match(/github\.token/g)).toHaveLength(1);
    expect(job.permissions).toEqual(buildJob(cron).permissions);
  });

  it("leaves the workflow as it is without it", () => {
    for (const plan of [own, cron]) {
      const off = DeployPlanSchema.parse({
        ...plan,
        app: { ...plan.app, build: { ...plan.app.build, githubToken: false } },
      });
      expect(rendered(off)).toBe(rendered(plan));
      expect(rendered(plan)).not.toContain("github.token");
    }
  });
});

describe("build values", () => {
  /** Evaluates `${{ secrets.NAME }}` the way GitHub does, with `values`. */
  function evaluated(content: string, values: Record<string, string>): Step[] {
    const doc = parse(content);
    const fill = (text: string) =>
      text.replace(/\$\{\{ secrets\.(\w+) \}\}/g, (_, name: string) => values[name] ?? "");
    return (doc.jobs.build.steps as Step[]).map((s) => ({
      ...s,
      ...(s.with === undefined
        ? {}
        : {
            with: Object.fromEntries(
              Object.entries(s.with).map(([k, v]) => [k, typeof v === "string" ? fill(v) : v]),
            ),
          }),
      ...(s.env === undefined
        ? {}
        : { env: Object.fromEntries(Object.entries(s.env).map(([k, v]) => [k, fill(v)])) }),
    }));
  }

  const token = fakeSecret("github-token");
  const values = {
    [DEPLOY_SECRETS.buildEnv]: "NEXT_PUBLIC_SITE=https://shop.example.com\n",
    [DEPLOY_SECRETS.buildSecrets]: `NPM_TOKEN=${token}\n`,
  };

  it.each(BUILDERS)(
    "%s: no secret name or value reaches build-args, and only the secret mounts get them",
    (builder) => {
      const content = rendered(planFor(builder));
      const steps = evaluated(content, values);
      for (const s of steps) {
        const args = String(s.with?.["build-args"] ?? "");
        expect(args).not.toContain("NPM_TOKEN");
        expect(args).not.toContain(token);
        expect(args).not.toContain(DEPLOY_SECRETS.buildSecrets);
        expect(s.run ?? "").not.toContain(token);
      }
      for (const line of content.split("\n")) {
        if (line.includes(`secrets.${DEPLOY_SECRETS.buildSecrets}`)) {
          expect(line).toMatch(/^\s+(secrets: |BUILD_SECRETS: |\$\{\{)/);
        }
      }
    },
  );

  it("Dockerfile builds: non-secret values become build args, secret ones BuildKit secrets", () => {
    const push = evaluated(rendered(planFor("generated-dockerfile")), values).find(
      (s) => s.id === "push",
    );
    expect(push?.with?.["build-args"]).toBe(values[DEPLOY_SECRETS.buildEnv]);
    expect(push?.with?.secrets).toBe(values[DEPLOY_SECRETS.buildSecrets]);
  });

  it.each(BUILDERS)(
    "%s: a variable marked as a build argument reaches the build as the client-exposed ones",
    (builder) => {
      const plan = planFor(builder);
      const marked = DeployPlanSchema.parse({
        ...plan,
        app: {
          ...plan.app,
          env: [
            ...plan.app.env,
            { name: "PLUGINS", secret: false, source: "user", buildArg: true },
          ],
        },
      });
      // Provision writes it into the build values; the build job carries them whatever their names.
      expect(rendered(marked)).toBe(rendered(plan));
    },
  );

  it("Buildpacks gets the non-secret values with --env and never reads the secret ones", () => {
    const pack = step(buildJob(planFor("buildpacks")), "pack");
    expect(pack?.env?.BUILD_ENV).toBe(`\${{ secrets.${DEPLOY_SECRETS.buildEnv} }}`);
    expect(JSON.stringify(pack)).not.toContain(DEPLOY_SECRETS.buildSecrets);
  });

  it("Railpack lists every build value's name in its plan and reads the values as secrets", () => {
    const steps = evaluated(rendered(planFor("railpack")), values);
    const build = steps.find((s) => s.id === "railpack");
    expect(build?.with?.secrets).toContain(values[DEPLOY_SECRETS.buildEnv]);
    expect(build?.with?.secrets).toContain(values[DEPLOY_SECRETS.buildSecrets]);
    expect(build?.with?.["build-args"]).toBe(
      `BUILDKIT_SYNTAX=${IMAGES.railpackFrontend.ref}\nsecrets-hash=\${{ steps.prepare.outputs.hash }}\n`,
    );
    const prepare = step(buildJob(planFor("railpack")), "prepare");
    expect(prepare?.env).toEqual({
      BUILD_ENV: `\${{ secrets.${DEPLOY_SECRETS.buildEnv} }}`,
      BUILD_SECRETS: `\${{ secrets.${DEPLOY_SECRETS.buildSecrets} }}`,
    });
  });
});

describe("Buildpacks", () => {
  const job = buildJob(planFor("buildpacks"));

  it("installs the pinned pack after checking OpsCrew's checksum, builds build-<sha> with --env settings and seals it", () => {
    const names = job.steps.map((s) => s.id ?? s.name ?? s.uses);
    const install = names.indexOf(`Install pack ${TOOLS.pack.version}`);
    expect(install).toBeGreaterThan(0);
    expect(install).toBeLessThan(names.indexOf("pack"));
    expect(names.indexOf("pack")).toBeLessThan(names.indexOf("Write the seal Dockerfile"));
    expect(names.indexOf("Write the seal Dockerfile")).toBeLessThan(names.indexOf("push"));
    const download = job.steps[install]?.run ?? "";
    expect(download).toContain(toolDownloadUrl("pack", "amd64"));
    expect(download).toContain(`echo "${TOOLS.pack.sha256.amd64}  `);
    expect(download.indexOf("sha256sum -c -")).toBeLessThan(download.indexOf("sudo install"));
    // Not the setup action, which checks pack against a checksum from the same release.
    expect(JSON.stringify(job)).not.toContain("setup-pack");
    const script = step(job, "pack")?.run ?? "";
    expect(script).toContain("settings=(--env BP_GO_VERSION=1.26)");
    expect(script).toContain('pack build "$NAME:build-$GITHUB_SHA"');
    expect(script).toContain('--publish --cache-image "$NAME:buildcache"');
    expect(script).not.toContain("project.toml");
    const seal = step(job, "push");
    expect(seal?.name).toBe("Seal and push the image");
    expect(seal?.with).toMatchObject({
      context: ".",
      file: "${{ runner.temp }}/seal/Dockerfile",
      "cache-from": "type=gha,scope=seal",
      "cache-to": "type=gha,mode=min,scope=seal",
    });
    expect(seal?.with?.["build-args"]).toBeUndefined();
  });

  it.each([
    ["java", "25", "BP_JVM_VERSION=25"],
    ["dotnet", "10.0", "BP_DOTNET_FRAMEWORK_VERSION=10.0"],
    ["ruby", "3.4.10", "BP_MRI_VERSION=3.4.10"],
    ["python", "3.14", "BP_CPYTHON_VERSION=3.14"],
  ] as const)("passes the %s version %s explicitly", (language, version, setting) => {
    const plan = withBuild(serverPlan(), "buildpacks", { language, version });
    expect(step(buildJob(plan), "pack")?.run).toContain(`settings=(--env ${setting})`);
  });

  it("removes the secret files .dockerignore lists from the checkout before pack builds", () => {
    const names = job.steps.map((s) => s.id ?? s.name ?? s.uses);
    const remove = names.indexOf("Keep secret files out of the Buildpacks build");
    expect(remove).toBeGreaterThan(0);
    expect(remove).toBeLessThan(names.indexOf("pack"));
    const script = job.steps[remove]?.run ?? "";
    for (const name of [".env", ".env.*", "*.pem", "*.key"]) expect(script).toContain(`'${name}'`);
    expect(script).toContain("! -name '.env.example'");
    expect(script).toContain("-name node_modules -o -name .git");
    // Only the Buildpacks build: BuildKit reads .dockerignore itself.
    for (const builder of ["generated-dockerfile", "own-dockerfile", "railpack"] as const) {
      expect(rendered(planFor(builder))).not.toContain("Buildpacks does not read .dockerignore");
    }
  });

  it("installs the arm64 pack on the arm64 runner", () => {
    const plan = withBuild(testPlan({ provider: "own", arch: "arm64" }), "buildpacks");
    const install = buildJob(plan).steps.find((s) => s.name?.startsWith("Install pack"))?.run;
    expect(install).toContain(toolDownloadUrl("pack", "arm64"));
    expect(install).toContain(TOOLS.pack.sha256.arm64);
  });
});

describe("Railpack", () => {
  it("installs the pinned CLI after checking its checksum, then plans and builds build-<sha>", () => {
    const job = buildJob(planFor("railpack"));
    const install = job.steps.find((s) => s.name === `Install Railpack ${TOOLS.railpack.version}`);
    const script = install?.run ?? "";
    expect(script).toContain(
      `https://github.com/railwayapp/railpack/releases/download/v${TOOLS.railpack.version}/railpack-v${TOOLS.railpack.version}-x86_64-unknown-linux-musl.tar.gz`,
    );
    expect(script).toContain(`echo "${TOOLS.railpack.sha256.amd64}  `);
    expect(script.indexOf("sha256sum -c -")).toBeLessThan(script.indexOf("sudo install"));
    const prepare = step(job, "prepare")?.run ?? "";
    expect(prepare).toContain('railpack prepare "." --plan-out "$RUNNER_TEMP/railpack-plan.json"');
    const build = step(job, "railpack");
    expect(build?.with).toMatchObject({
      context: ".",
      file: "${{ runner.temp }}/railpack-plan.json",
      push: true,
      tags: "${{ steps.image.outputs.name }}:build-${{ github.sha }}",
      provenance: false,
      "cache-from": "type=gha,scope=railpack",
      "cache-to": "type=gha,mode=min,scope=railpack",
    });
  });

  it.each([
    ["node", "24", "RAILPACK_NODE_VERSION=24"],
    ["python", "3.14", "RAILPACK_PYTHON_VERSION=3.14"],
    ["go", "1.26", "RAILPACK_GO_VERSION=1.26"],
    ["ruby", "4.0.7", "RAILPACK_RUBY_VERSION=4.0.7"],
    ["java", "25", "RAILPACK_JDK_VERSION=25"],
    ["dotnet", "10.0", "RAILPACK_DOTNET_VERSION=10.0"],
    ["rust", "1.98", "RAILPACK_RUST_VERSION=1.98"],
  ] as const)("hands Railpack the recorded %s version %s", (language, version, setting) => {
    const job = buildJob(withBuild(serverPlan(), "railpack", { language, version }));
    expect(step(job, "prepare")?.run).toContain(`values=(--env ${setting})`);
    // Railpack's frontend reads every value of its plan as a BuildKit secret.
    expect(String(step(job, "railpack")?.with?.secrets).split("\n")[0]).toBe(setting);
  });

  it("has no version setting to hand Railpack for PHP, which reads composer.json itself", () => {
    const php = buildJob(withBuild(noServices(), "railpack", { language: "php" }));
    expect(step(php, "prepare")?.run).toContain(
      `values=(--env "RAILPACK_PHP_EXTENSIONS=$php_extensions")`,
    );
    expect(String(step(php, "railpack")?.with?.secrets)).not.toContain("VERSION");
    const other = buildJob(withBuild(noServices(), "railpack", { language: "other" }));
    expect(step(other, "prepare")?.run).toContain("values=()");
    expect(String(step(other, "railpack")?.with?.secrets)).not.toContain("RAILPACK_");
  });

  it("installs the arm64 CLI on the arm64 runner", () => {
    const plan = withBuild(testPlan({ provider: "own", arch: "arm64" }), "railpack");
    const job = buildJob(plan);
    expect(job["runs-on"]).toBe("ubuntu-24.04-arm");
    const install = job.steps.find((s) => s.name?.startsWith("Install Railpack"))?.run ?? "";
    expect(install).toContain("-arm64-unknown-linux-musl.tar.gz");
    expect(install).toContain(TOOLS.railpack.sha256.arm64);
  });

  describe("a plain PHP app's web root (app.build.webRoot)", () => {
    it("is handed to Railpack's plan, and the build reads it as a BuildKit secret", () => {
      const job = buildJob(plainPhp(noServices()));
      expect(step(job, "prepare")?.run).toContain(
        'values=(--env RAILPACK_PHP_ROOT_DIR=/app/public --env "RAILPACK_PHP_EXTENSIONS=$php_extensions")',
      );
      // Railpack's frontend reads every value of its plan as a secret: without it the build fails.
      expect(String(step(job, "railpack")?.with?.secrets).split("\n")[0]).toBe(
        "RAILPACK_PHP_ROOT_DIR=/app/public",
      );
    });

    it("is in the folder the app runs in", () => {
      const base = noServices();
      const subfolder = DeployPlanSchema.parse({
        ...base,
        app: { ...base.app, dockerfile: "apps/web/Dockerfile" },
      });
      const job = buildJob(withBuild(subfolder, "railpack", { language: "php", webRoot: "web/" }));
      expect(step(job, "prepare")?.run).toContain(
        'values=(--env RAILPACK_PHP_ROOT_DIR=/app/apps/web/web --env "RAILPACK_PHP_EXTENSIONS=$php_extensions")',
      );
    });

    it("refuses a folder name the workflow's script cannot hold", () => {
      expect(() =>
        rendered(withBuild(serverPlan(), "railpack", { language: "php", webRoot: "my site" })),
      ).toThrow(
        'The web root /app/my site (app.build.webRoot in opscrew/plan.yaml) has a character OpsCrew cannot use there: only letters, digits, ".", "_", "-" and "/" work.',
      );
    });

    it("leaves a PHP app without one as before: Railpack's own setting is never set", () => {
      const job = jobYaml(rendered(planFor("railpack", "php")), "build");
      expect(job).not.toContain("RAILPACK_PHP_ROOT_DIR");
      expect(job).not.toContain("chmod");
    });
  });

  describe("a PHP app's extensions: intl, zip and its services' drivers (RAILPACK_PHP_EXTENSIONS)", () => {
    const settings = (plan: DeployPlan) => {
      const job = buildJob(plan);
      return {
        prepare: step(job, "prepare")?.run ?? "",
        secrets: String(step(job, "railpack")?.with?.secrets).split("\n"),
      };
    };
    const php = (plan: DeployPlan) => withBuild(plan, "railpack", { language: "php" });

    it("are the step's list, handed to Railpack's plan and read as a BuildKit secret, each once and sorted", () => {
      const every = DeployPlanSchema.parse({
        ...withServices([
          { kind: "postgres", name: "db" },
          { kind: "mysql", name: "orders" },
          { kind: "mariadb", name: "shopdb" },
          { kind: "valkey", name: "cache" },
          { kind: "dragonfly", name: "queue", options: { mode: "queue" } },
          { kind: "mongodb", name: "docs" },
          { kind: "rabbitmq", name: "mq" },
        ]),
        externalServices: ["redis", "stripe"],
      });
      const { prepare, secrets } = settings(php(every));
      expect(prepare).toContain("php_extensions=intl,mongodb,pdo_mysql,pdo_pgsql,redis,zip\n");
      expect(prepare).toContain(`values=(--env "RAILPACK_PHP_EXTENSIONS=$php_extensions")`);
      expect(secrets[0]).toBe(
        "RAILPACK_PHP_EXTENSIONS=${{ steps.prepare.outputs.php_extensions }}",
      );
    });

    it("come from the services the app keeps where they are hosted too", () => {
      const external = DeployPlanSchema.parse({ ...noServices(), externalServices: ["mysql"] });
      expect(settings(php(external)).prepare).toContain("php_extensions=intl,pdo_mysql,zip\n");
    });

    it("follow the web root of a plain PHP app, and come for a Laravel app too", () => {
      expect(settings(plainPhp(serverPlan())).prepare).toContain(
        "php_extensions=intl,pdo_pgsql,zip\n",
      );
      expect(settings(php(serverPlan())).prepare).toContain("php_extensions=intl,pdo_pgsql,zip\n");
    });

    it("add the extensions the app's Composer packages require, each once and sorted", () => {
      // Horizon's pcntl and posix, a development package's sockets, and intl named twice.
      const plan = php(serverPlan());
      const build = plan.app.build;
      if (build === undefined) throw new Error("the fixture has a build");
      const required = DeployPlanSchema.parse({
        ...plan,
        app: {
          ...plan.app,
          build: { ...build, phpExtensions: ["intl", "pcntl", "posix", "sockets"] },
        },
      });
      const { prepare } = settings(required);
      expect(prepare).toContain("php_extensions=intl,pcntl,pdo_pgsql,posix,sockets,zip\n");
    });

    it("are intl and zip alone without such a service, and left out for every other language", () => {
      const queueOnly = withServices([{ kind: "rabbitmq", name: "mq" }]);
      const alone = "php_extensions=intl,zip\n";
      expect(settings(php(queueOnly)).prepare).toContain(alone);
      expect(settings(php(noServices())).prepare).toContain(alone);
      const node = buildJob(
        withBuild(serverPlan(), "railpack", { language: "node", version: "24" }),
      );
      expect(JSON.stringify(node)).not.toContain("RAILPACK_PHP_EXTENSIONS");
    });
  });
});

function bashWorks(): boolean {
  try {
    return spawnSync("bash", ["-c", "echo ok"], { encoding: "utf8" }).stdout?.trim() === "ok";
  } catch {
    return false;
  }
}

describe.skipIf(!bashWorks())("the build scripts in bash", { timeout: 180_000 }, () => {
  let work = "";
  beforeEach(() => {
    work = mkdtempSync(join(tmpdir(), "opscrew-build-")).replaceAll("\\", "/");
    mkdirSync(join(work, "tmp"));
  });
  afterEach(() => rmSync(work, { recursive: true, force: true }));

  const DIGEST = `sha256:${"c".repeat(64)}`;
  function bash(script: string, env: Record<string, string>) {
    const result = spawnSync("bash", ["-c", script], {
      // Never OpsCrew's own checkout: the pack step moves `.git` out of its build context.
      cwd: work,
      env: {
        ...process.env,
        RUNNER_TEMP: `${work}/tmp`,
        GITHUB_OUTPUT: `${work}/output`,
        GITHUB_SHA: "f".repeat(40),
        ...env,
      },
      encoding: "utf8",
    });
    return { status: result.status, output: `${result.stdout}${result.stderr}` };
  }
  const output = () =>
    existsSync(join(work, "output")) ? readFileSync(join(work, "output"), "utf8") : "";

  // pack writes report.toml into the folder only when it exists (R8), and logs its arguments.
  const FAKE_PACK = [
    "pack() {",
    '  printf "%s\\n" "$@" > "$RUNNER_TEMP/pack-args"',
    '  local dir="${@: -1}"',
    '  [[ -d "$dir" ]] || { echo "report written as a file" > "$dir"; return 0; }',
    `  printf '[image]\\n  tags = ["x"]\\n  digest = "${DIGEST}"\\n  manifest-size = 1\\n' > "$dir/report.toml"`,
    "}",
  ].join("\n");

  it("the report-only scan never fails the job: a pull is retried once, then only warns", () => {
    const script =
      step(buildJob(planFor(BUILDERS[0] as ImageBuilder)), "Scan the image (report only)")?.run ??
      "";
    // docker and sleep stubbed: `pull` fails PULL_FAILS times, every call is logged.
    const stubs = [
      "docker() {",
      '  echo "$1" >> "$RUNNER_TEMP/calls"',
      '  if [[ "$1" == pull ]]; then',
      '    local n; n=$(cat "$RUNNER_TEMP/pulls" 2>/dev/null || echo 0); n=$((n + 1))',
      '    echo "$n" > "$RUNNER_TEMP/pulls"; (( n > PULL_FAILS ))',
      "  fi",
      "}",
      'sleep() { echo "sleep $1" >> "$RUNNER_TEMP/calls"; }',
    ].join("\n");
    const calls = () =>
      readFileSync(join(work, "tmp", "calls"), "utf8")
        .trim()
        .split("\n");
    const image = `ghcr.io/acme/shop@${DIGEST}`;

    const failing = bash(`${stubs}\n${script}`, { IMAGE: image, PULL_FAILS: "2" });
    expect(failing.status, failing.output).toBe(0);
    expect(failing.output).toContain("::warning::The image scan (Trivy) could not pull the image");
    // The logout still runs, so the job never keeps its write token; Trivy doesn't run.
    expect(calls()).toEqual(["pull", "sleep 10", "pull", "logout"]);

    rmSync(join(work, "tmp", "calls"));
    rmSync(join(work, "tmp", "pulls"));
    const retried = bash(`${stubs}\n${script}`, { IMAGE: image, PULL_FAILS: "1" });
    expect(retried.status, retried.output).toBe(0);
    expect(retried.output).not.toContain("::warning::");
    expect(calls()).toEqual(["pull", "sleep 10", "pull", "logout", "run"]);
  });

  it("reads pack's digest from report.toml and passes each build value with --env", () => {
    const script = step(buildJob(planFor("buildpacks")), "pack")?.run ?? "";
    const result = bash(`${FAKE_PACK}\n${script}`, {
      NAME: "ghcr.io/acme/shop",
      BUILD_ENV: "NEXT_PUBLIC_SITE=https://shop.example.com\n# a comment\n\nA=b c\n",
    });
    expect(result.status, result.output).toBe(0);
    expect(output()).toBe(`digest=${DIGEST}\n`);
    const args = readFileSync(join(work, "tmp", "pack-args"), "utf8").split("\n");
    expect(args.slice(0, 2)).toEqual(["build", `ghcr.io/acme/shop:build-${"f".repeat(40)}`]);
    const envs = args.flatMap((a, i) => (a === "--env" ? [args[i + 1]] : []));
    expect(envs).toEqual([
      "BP_GO_VERSION=1.26",
      "NEXT_PUBLIC_SITE=https://shop.example.com",
      "A=b c",
    ]);
  });

  it("removes secret files from the Buildpacks build context, naming each and never its content", () => {
    const secretValue = fakeSecret("github-token");
    const files = {
      ".env": `TOKEN=${secretValue}\n`,
      ".env.production": "A=1\n",
      "apps/api/.env.local": "A=1\n",
      "certs/server.pem": "pem\n",
      "id.key": "key\n",
      ".env.example": "TOKEN=\n",
      "apps/api/.env.example": "A=\n",
      "node_modules/pkg/.env": "A=1\n",
      ".git/hooks/x.key": "x\n",
      "src/app.js": "app\n",
      "config.keys": "not a key file\n",
    };
    const run = (context: string) => {
      const repo = join(work, "repo");
      rmSync(repo, { recursive: true, force: true });
      for (const [path, content] of Object.entries(files)) {
        mkdirSync(join(repo, path, ".."), { recursive: true });
        writeFileSync(join(repo, path), content);
      }
      const plan = {
        ...planFor("buildpacks"),
        app: { ...planFor("buildpacks").app, buildContext: context },
      };
      const script = step(buildJob(plan), "Keep secret files out of the Buildpacks build")?.run;
      const result = bash(`cd "${repo}"\n${script}`, {});
      const left = Object.keys(files).filter((path) => existsSync(join(repo, path)));
      return { ...result, left };
    };

    const root = run(".");
    expect(root.status, root.output).toBe(0);
    expect(root.left.sort()).toEqual(
      [
        ".env.example",
        "apps/api/.env.example",
        "node_modules/pkg/.env",
        ".git/hooks/x.key",
        "src/app.js",
        "config.keys",
      ].sort(),
    );
    expect(root.output.trim().split("\n").sort()).toEqual(
      [".env", ".env.production", "apps/api/.env.local", "certs/server.pem", "id.key"]
        .map((path) => `removed ${path} from the build: Buildpacks does not read .dockerignore`)
        .sort(),
    );
    expect(root.output).not.toContain(secretValue);

    // An app folder as the context: only that folder is touched.
    const folder = run("apps/api");
    expect(folder.status, folder.output).toBe(0);
    expect(folder.output.trim()).toBe(
      "removed apps/api/.env.local from the build: Buildpacks does not read .dockerignore",
    );
    expect(folder.left).toContain(".env");
  });

  /**
   * Runs the pack step in a checkout (`work/repo`, with `.git` and an app folder) for the build
   * `context`, with a fake pack that records whether `.git` is in its `--path` and at the
   * checkout's root while it runs, then exits with `code`.
   */
  function packWithGit(context: string, code: number) {
    const repo = join(work, "repo");
    for (const dir of [".git/objects", "apps/api"]) mkdirSync(join(repo, dir), { recursive: true });
    writeFileSync(join(repo, ".git/objects/blob"), "a committed file\n");
    const fakePack = [
      "pack() {",
      "  local path; path=\"$(printf '%s\\n' \"$@\" | sed -n '/^--path$/{n;p;}')\"",
      '  { [[ -e "$path/.git" ]] && echo "context: .git" || echo "context: none"',
      '    [[ -e .git ]] && echo "root: .git" || echo "root: none"; } > "$RUNNER_TEMP/pack-saw"',
      `  [[ ${code} -eq 0 ]] || return ${code}`,
      `  printf '[image]\\n  digest = "${DIGEST}"\\n' > "\${@: -1}/report.toml"`,
      "}",
    ].join("\n");
    const plan = {
      ...planFor("buildpacks"),
      app: { ...planFor("buildpacks").app, buildContext: context },
    };
    const script = step(buildJob(plan), "pack")?.run ?? "";
    const result = bash(`cd "${repo}"\n${fakePack}\n${script}`, { NAME: "ghcr.io/acme/shop" });
    return {
      ...result,
      saw: readFileSync(join(work, "tmp", "pack-saw"), "utf8"),
      restored: existsSync(join(repo, ".git/objects/blob")),
      leftInTemp: existsSync(join(work, "tmp", "opscrew-git")),
    };
  }

  it("keeps .git out of a Buildpacks build of the checkout's root and restores it after pack", () => {
    const root = packWithGit(".", 0);
    expect(root.status, root.output).toBe(0);
    expect(root.saw).toBe("context: none\nroot: none\n");
    expect(root.restored).toBe(true);
    expect(root.leftInTemp).toBe(false);
    expect(output()).toBe(`digest=${DIGEST}\n`);
  });

  it("restores .git when pack fails", () => {
    const failed = packWithGit(".", 3);
    expect(failed.status).toBe(3);
    expect(failed.saw).toBe("context: none\nroot: none\n");
    expect(failed.restored).toBe(true);
    expect(failed.leftInTemp).toBe(false);
  });

  it("leaves .git in place for an app folder, which does not contain it", () => {
    const folder = packWithGit("apps/api", 0);
    expect(folder.status, folder.output).toBe(0);
    expect(folder.saw).toBe("context: none\nroot: .git\n");
    expect(folder.restored).toBe(true);
  });

  it("stops when pack reports no digest", () => {
    const script = step(buildJob(planFor("buildpacks")), "pack")?.run ?? "";
    const noDigest = 'pack() { printf \'[image]\\n  tags = ["x"]\\n\' > "${@: -1}/report.toml"; }';
    const result = bash(`${noDigest}\n${script}`, { NAME: "ghcr.io/acme/shop" });
    expect(result.status).toBe(1);
    expect(result.output).toContain("::error::pack did not report the digest");
    expect(output()).toBe("");
  });

  const sealOf = (plan: DeployPlan) => {
    const seal = step(buildJob(plan), "Write the seal Dockerfile");
    const base = `ghcr.io/acme/shop:build-${"f".repeat(40)}@${DIGEST}`;
    expect(seal?.env?.BASE).toMatch(
      /^\$\{\{ steps\.image\.outputs\.name \}\}:build-\$\{\{ github\.sha \}\}@\$\{\{ steps\.\w+\.outputs\.digest \}\}$/,
    );
    const result = bash(seal?.run ?? "", { BASE: base });
    expect(result.status, result.output).toBe(0);
    return readFileSync(join(work, "tmp", "seal", "Dockerfile"), "utf8");
  };

  it("seals a Buildpacks image with FROM <build-sha>@<digest> only", () => {
    expect(sealOf(planFor("buildpacks"))).toBe(
      `FROM ghcr.io/acme/shop:build-${"f".repeat(40)}@${DIGEST}\n`,
    );
  });

  it.each([
    ["ruby", "tmp log storage db", []],
    [
      "php",
      "storage bootstrap/cache database",
      [
        // FrankenPHP's file capability cannot be granted under cap_drop ALL and no-new-privileges.
        'RUN bin="$(command -v frankenphp)" && cp "$bin" "$bin.new" && mv "$bin.new" "$bin"',
        // Laravel's storage link, made while the web root is still writable (it stays root's).
        "RUN if [ -d /app/public ]; then ln -sfn ../storage/app/public /app/public/storage; fi",
        // Filament's published files, which Composer's scripts make and Railpack skips, when the
        // lock has Filament: logged to stderr, so no log file of root's is left for the app.
        'RUN if grep -qF "\\"filament/filament\\"" /app/composer.lock 2>/dev/null; then cd /app && LOG_CHANNEL=stderr php artisan filament:assets; fi',
        // The caches Railpack's build made without the app's settings: every container reads the
        // server's instead, and the web's start makes them again from those.
        "RUN rm -f /app/bootstrap/cache/config.php /app/bootstrap/cache/routes-*.php /app/bootstrap/cache/events.php",
      ],
    ],
  ] as const)(
    "seals a Railpack %s image as uid 10001, owning its writable folders",
    (language, dirs, extra) => {
      const folders = dirs
        .split(" ")
        .map((d) => `/app/${d}`)
        .join(" ");
      expect(sealOf(planFor("railpack", language))).toBe(
        [
          `FROM ghcr.io/acme/shop:build-${"f".repeat(40)}@${DIGEST}`,
          `RUN mkdir -p ${folders} && chown -R 10001:10001 ${folders}`,
          ...extra,
          "USER 10001:10001",
          "",
        ].join("\n"),
      );
    },
  );

  it("seals other Railpack images as uid 10001 without a chown", () => {
    expect(sealOf(planFor("railpack", "rust"))).toBe(
      `FROM ghcr.io/acme/shop:build-${"f".repeat(40)}@${DIGEST}\nUSER 10001:10001\n`,
    );
  });

  const supercronic = (arch: PinArch) =>
    `ADD --checksum=sha256:${TOOLS.supercronic.sha256[arch]} --chmod=755 ${toolDownloadUrl("supercronic", arch)} /usr/local/bin/supercronic`;

  it.each(["own-dockerfile", "buildpacks", "railpack"] as const)(
    "%s: the seal adds supercronic when the plan has cron jobs",
    (builder) => {
      const seal = sealOf(withProcesses(planFor(builder, "ruby"), { cron: [NIGHTLY] }));
      expect(seal).toMatchSnapshot();
      const lines = seal.split("\n");
      expect(lines.filter((line) => line.startsWith("ADD "))).toEqual([supercronic("amd64")]);
      // The image keeps its user: Railpack's seal sets it last, the others never change it.
      expect(lines.filter((line) => line.startsWith("USER "))).toEqual(
        builder === "railpack" ? ["USER 10001:10001"] : [],
      );
      if (builder === "railpack") {
        expect(lines.indexOf(supercronic("amd64"))).toBeLessThan(lines.indexOf("USER 10001:10001"));
      }
    },
  );

  it("seals with the arm64 supercronic on an arm64 server", () => {
    const arm = withProcesses(
      withBuild(testPlan({ provider: "own", arch: "arm64" }), "buildpacks"),
      { cron: [NIGHTLY] },
    );
    expect(sealOf(arm)).toContain(supercronic("arm64"));
  });

  describe("on SQLite, the database's folder owned by the app's user", () => {
    const from = `FROM ghcr.io/acme/shop:build-${"f".repeat(40)}@${DIGEST}`;

    it("Railpack: with the framework's writable folders, before uid 10001", () => {
      expect(sealOf(withSqlite(planFor("railpack", "rust"), { dir: "data" }))).toBe(
        [
          from,
          "RUN mkdir -p /app/data && chown -R 10001:10001 /app/data",
          "USER 10001:10001",
          "",
        ].join("\n"),
      );
      // Rails keeps its database in storage/, one of its writable folders already.
      const folders = "/app/tmp /app/log /app/storage /app/db";
      expect(sealOf(withSqlite(planFor("railpack", "ruby")))).toBe(
        [
          from,
          `RUN mkdir -p ${folders} && chown -R 10001:10001 ${folders}`,
          "USER 10001:10001",
          "",
        ].join("\n"),
      );
    });

    it("Buildpacks: made by root for the run image's user, which the image keeps", () => {
      expect(sealOf(withSqlite(planFor("buildpacks")))).toBe(
        [
          from,
          "USER root",
          "RUN mkdir -p /workspace/storage && chown -R 1002:1001 /workspace/storage",
          "USER 1002:1001",
          "",
        ].join("\n"),
      );
    });

    it("an own Dockerfile: sealed only on SQLite, WORKDIR making the folder as the image's user", () => {
      const own = withSqlite(planFor("own-dockerfile"), { workdir: "/srv/app" });
      expect(sealOf(own)).toBe(
        [from, "WORKDIR /srv/app/storage", "WORKDIR /srv/app", ""].join("\n"),
      );
      expect(step(buildJob(own), "own")?.with?.tags).toBe(
        "${{ steps.image.outputs.name }}:build-${{ github.sha }}",
      );
      const keepAll = withPlan(own, { imageRetention: { enabled: false } });
      expect(parse(rendered(keepAll)).jobs.prune?.steps[0]?.name).toBe(
        "Delete intermediate and old pull request images",
      );
      const both = sealOf(withProcesses(own, { cron: [NIGHTLY] })).split("\n");
      expect(both.slice(1, 4)).toEqual([
        supercronic("amd64"),
        "WORKDIR /srv/app/storage",
        "WORKDIR /srv/app",
      ]);
    });

    it("OpsCrew's own Dockerfile makes the folder itself, so it needs no seal", () => {
      const generated = withSqlite(planFor("generated-dockerfile"));
      expect(buildJob(generated)).toEqual(buildJob(planFor("generated-dockerfile")));
    });
  });

  describe("the kept folder (storage.files), owned by the app's user as SQLite's", () => {
    const from = `FROM ghcr.io/acme/shop:build-${"f".repeat(40)}@${DIGEST}`;

    it("Railpack: with the writable folders and SQLite's, before uid 10001", () => {
      expect(sealOf(withFiles(planFor("railpack", "rust"), { dir: "uploads" }))).toBe(
        [
          from,
          "RUN mkdir -p /app/uploads && chown -R 10001:10001 /app/uploads",
          "USER 10001:10001",
          "",
        ].join("\n"),
      );
      const both = withFiles(withSqlite(planFor("railpack", "rust"), { dir: "data" }), {
        dir: "uploads",
      });
      expect(sealOf(both).split("\n")[1]).toBe(
        "RUN mkdir -p /app/data /app/uploads && chown -R 10001:10001 /app/data /app/uploads",
      );
    });

    it("Buildpacks: made by root for the run image's user, beside SQLite's", () => {
      expect(sealOf(withFiles(planFor("buildpacks"), { dir: "uploads" }))).toBe(
        [
          from,
          "USER root",
          "RUN mkdir -p /workspace/uploads && chown -R 1002:1001 /workspace/uploads",
          "USER 1002:1001",
          "",
        ].join("\n"),
      );
      expect(sealOf(withFiles(withSqlite(planFor("buildpacks")), { dir: "uploads" }))).toContain(
        "RUN mkdir -p /workspace/storage /workspace/uploads && chown -R 1002:1001 /workspace/storage /workspace/uploads\n",
      );
    });

    it("an own Dockerfile: sealed for the kept folder alone, WORKDIR making each folder", () => {
      const own = withFiles(planFor("own-dockerfile"), { dir: "uploads", workdir: "/srv/app" });
      expect(sealOf(own)).toBe(
        [from, "WORKDIR /srv/app/uploads", "WORKDIR /srv/app", ""].join("\n"),
      );
      expect(step(buildJob(own), "own")?.with?.tags).toBe(
        "${{ steps.image.outputs.name }}:build-${{ github.sha }}",
      );
      const both = withFiles(withSqlite(planFor("own-dockerfile"), { workdir: "/srv/app" }), {
        dir: "uploads",
      });
      expect(sealOf(both)).toBe(
        [from, "WORKDIR /srv/app/storage", "WORKDIR /srv/app/uploads", "WORKDIR /srv/app", ""].join(
          "\n",
        ),
      );
      const abs = withFiles(
        withSqlite(planFor("own-dockerfile"), {
          dir: "/var/lib/app/sqlite",
          workdir: "/srv/app",
        }),
        { dir: "/var/lib/app/assets" },
      );
      expect(sealOf(abs)).toBe(
        [
          from,
          "WORKDIR /var/lib/app/sqlite",
          "WORKDIR /var/lib/app/assets",
          "WORKDIR /srv/app",
          "",
        ].join("\n"),
      );
      const absNoWorkdir = withFiles(planFor("own-dockerfile"), { dir: "/var/lib/app/assets" });
      expect(() => rendered(absNoWorkdir)).toThrow("has no WORKDIR with an absolute path");
    });

    it("prepares every storage.volumes folder across Railpack, Buildpacks, and own-dockerfile seals (feature 069)", () => {
      const railpack = DeployPlanSchema.parse({
        ...planFor("railpack", "rust"),
        storage: {
          volumes: [
            { name: "media", dir: "storage/media" },
            { name: "app-cache", dir: "storage/cache" },
          ],
        },
      });
      expect(sealOf(railpack).split("\n")[1]).toBe(
        "RUN mkdir -p /app/storage/media /app/storage/cache && chown -R 10001:10001 /app/storage/media /app/storage/cache",
      );

      const buildpacks = DeployPlanSchema.parse({
        ...planFor("buildpacks"),
        storage: { volumes: [{ name: "media", dir: "storage/media" }] },
      });
      expect(sealOf(buildpacks)).toContain(
        "RUN mkdir -p /workspace/storage/media && chown -R 1002:1001 /workspace/storage/media\n",
      );

      const ownBase = planFor("own-dockerfile");
      const own = DeployPlanSchema.parse({
        ...ownBase,
        app: {
          ...ownBase.app,
          build: {
            ...(ownBase.app.build as NonNullable<DeployPlan["app"]["build"]>),
            workdir: "/srv/app",
          },
        },
        storage: {
          volumes: [
            { name: "vmail", dir: "/var/vmail" },
            { name: "rspamd", dir: "/var/lib/rspamd" },
          ],
        },
      });
      expect(sealOf(own)).toBe(
        [from, "WORKDIR /var/vmail", "WORKDIR /var/lib/rspamd", "WORKDIR /srv/app", ""].join("\n"),
      );
    });
  });

  describe("a plain PHP app's folder, which accepts new files", () => {
    const from = `FROM ghcr.io/acme/shop:build-${"f".repeat(40)}@${DIGEST}`;
    const frankenphp =
      'RUN bin="$(command -v frankenphp)" && cp "$bin" "$bin.new" && mv "$bin.new" "$bin"';

    it("is mode 1777, as /tmp; the seal makes no storage link and keeps FrankenPHP's line", () => {
      expect(sealOf(withFiles(plainPhp(serverPlan())))).toBe(
        [
          from,
          "RUN mkdir -p /app/storage && chown -R 10001:10001 /app/storage",
          "RUN chmod 1777 /app",
          frankenphp,
          "USER 10001:10001",
          "",
        ].join("\n"),
      );
    });

    it("gives the app's user only the folders a volume keeps, none of Laravel's", () => {
      expect(sealOf(plainPhp(serverPlan()))).toBe(
        [from, "RUN chmod 1777 /app", frankenphp, "USER 10001:10001", ""].join("\n"),
      );
      const both = withFiles(withSqlite(plainPhp(serverPlan()), { dir: "data" }), {
        dir: "uploads",
      });
      expect(sealOf(both).split("\n")[1]).toBe(
        "RUN mkdir -p /app/data /app/uploads && chown -R 10001:10001 /app/data /app/uploads",
      );
    });
  });

  it("retries railpack prepare only on its temporary-failure exit code and hashes the non-secret values", () => {
    const script = step(buildJob(planFor("railpack")), "prepare")?.run ?? "";
    const fake = [
      'railpack() { echo "$@" >> "$RUNNER_TEMP/calls"; n=$(( $(wc -l < "$RUNNER_TEMP/calls") )); [[ $n -ge ${OK_AT:-1} ]] && return 0; return ${FAIL_CODE:-75}; }',
      "sleep() { :; }",
    ].join("\n");
    const token = fakeSecret("github-token");
    const env = { BUILD_ENV: "A=1\n", BUILD_SECRETS: `NPM_TOKEN=${token}\n` };
    const retried = bash(`${fake}\n${script}`, { ...env, OK_AT: "2" });
    expect(retried.status, retried.output).toBe(0);
    const calls = readFileSync(join(work, "tmp", "calls"), "utf8")
      .trim()
      .split("\n");
    expect(calls).toHaveLength(2);
    // Railpack gets the secret's name only; its value reaches the build as a BuildKit secret.
    expect(calls[0]).toMatch(/--env A=1 --env NPM_TOKEN=$/);
    expect(calls.join("\n")).not.toContain(token);
    const hash = spawnSync("bash", ["-c", "printf '%s' 'A=1\n' | sha256sum | cut -d ' ' -f 1"], {
      encoding: "utf8",
    }).stdout.trim();
    expect(output()).toBe(`hash=${hash}\n`);

    rmSync(join(work, "tmp", "calls"));
    writeFileSync(join(work, "output"), "");
    const failed = bash(`${fake}\n${script}`, { ...env, OK_AT: "9", FAIL_CODE: "1" });
    expect(failed.status).toBe(1);
    expect(failed.output).toContain("::error::Railpack could not plan the build (exit code 1)");
    expect(
      readFileSync(join(work, "tmp", "calls"), "utf8")
        .trim()
        .split("\n"),
    ).toHaveLength(1);
  });

  describe("with a secret build value in the plan", () => {
    const withEnv = (...env: DeployPlan["app"]["env"]) => {
      const plan = planFor("railpack");
      return DeployPlanSchema.parse({ ...plan, app: { ...plan.app, env } });
    };
    const npm = { name: "NPM_TOKEN", secret: true, source: "user", buildSecret: true } as const;
    const prepare = (plan: DeployPlan) => step(buildJob(plan), "prepare")?.run ?? "";
    /** Railpack, whose plan has the names alone, and with `reads` that one's value too. */
    const railpack = (reads = "-") =>
      [
        "railpack() {",
        '  echo "$@" > "$RUNNER_TEMP/calls"; : > "$RUNNER_TEMP/railpack-plan.json"',
        '  for word in "$@"; do',
        `    case "$word" in ${reads}=*) echo "\${word#*=}" >> "$RUNNER_TEMP/railpack-plan.json" ;; esac`,
        "  done",
        "}",
      ].join("\n");

    it("names it with a text in place of the value, as Railpack drops a name without one", () => {
      const token = fakeSecret("github-token");
      const result = bash(`${railpack()}\n${prepare(withEnv(npm))}`, {
        BUILD_ENV: "A=1\n",
        BUILD_SECRETS: `NPM_TOKEN=${token}\n`,
      });
      expect(result.status, result.output).toBe(0);
      expect(result.output).not.toContain("::warning::");
      const calls = readFileSync(join(work, "tmp", "calls"), "utf8");
      expect(calls).toMatch(new RegExp(`--env A=1 --env NPM_TOKEN=${RAILPACK_NAME_ONLY}\n$`));
      expect(calls).not.toContain(token);
    });

    it("builds nothing when Railpack took that text for a setting of its own", () => {
      const plan = withEnv({ ...npm, name: "RAILPACK_BUILD_CMD" });
      const result = bash(`${railpack("RAILPACK_BUILD_CMD")}\n${prepare(plan)}`, {
        BUILD_SECRETS: `RAILPACK_BUILD_CMD=${fakeSecret("github-token")}\n`,
      });
      expect(result.status).toBe(1);
      expect(result.output).toContain("::error::Railpack reads a secret build value");
      expect(output()).toBe("");
    });

    it("says which one isn't stored, and doesn't name it to Railpack", () => {
      const plan = withEnv(
        npm,
        { ...npm, name: "SENTRY_TOKEN" },
        { ...npm, name: "EXTRA_TOKEN", optional: true },
      );
      const result = bash(`${railpack()}\n${prepare(plan)}`, {
        BUILD_SECRETS: `NPM_TOKEN=${fakeSecret("github-token")}\n`,
      });
      expect(result.status, result.output).toBe(0);
      expect(result.output).toContain("::warning::SENTRY_TOKEN is a secret build value");
      expect(result.output).toContain("`opscrew values set SENTRY_TOKEN`");
      expect(result.output.match(/::warning::/g)).toHaveLength(1);
      const calls = readFileSync(join(work, "tmp", "calls"), "utf8");
      expect(calls).not.toMatch(/SENTRY_TOKEN|EXTRA_TOKEN/);
    });

    it("leaves the pipeline of every other app as it was", () => {
      const before = rendered(planFor("railpack"));
      const others = [
        withEnv({ name: "API_TOKEN", secret: true, source: "user" }),
        withEnv({ name: "NEXT_PUBLIC_SITE", secret: false, source: "user" }),
      ];
      for (const plan of others) {
        expect(buildJob(plan)).toEqual(parse(before).jobs.build);
      }
      for (const builder of ["own-dockerfile", "buildpacks"] as const) {
        expect(rendered(planFor(builder))).not.toContain(RAILPACK_NAME_ONLY);
      }
      expect(before).not.toContain(RAILPACK_NAME_ONLY);
    });
  });

  it("gives railpack prepare a plain PHP app's web root and drivers before the build values", () => {
    const script = step(buildJob(plainPhp(serverPlan())), "prepare")?.run ?? "";
    const fake = 'railpack() { echo "$@" >> "$RUNNER_TEMP/calls"; }';
    const result = bash(`${fake}\n${script}`, { BUILD_ENV: "A=1\n", BUILD_SECRETS: "" });
    expect(result.status, result.output).toBe(0);
    expect(readFileSync(join(work, "tmp", "calls"), "utf8")).toMatch(
      / --env RAILPACK_PHP_ROOT_DIR=\/app\/public --env RAILPACK_PHP_EXTENSIONS=intl,pdo_pgsql,zip --env A=1\n$/,
    );
  });

  describe("reads the extensions composer.lock requires at build time", () => {
    const fake = 'railpack() { echo "$@" >> "$RUNNER_TEMP/calls"; }';
    const laravel = () => {
      // composer.json's own and require-dev extension, Horizon's pcntl, pest-plugin-browser's
      // sockets (a development package Railpack installs too), OPcache by Composer's name, and
      // names the build leaves out: one every PHP 8 build has, and one no shell line can carry.
      writeFileSync(
        join(work, "composer.json"),
        JSON.stringify({
          require: { php: "^8.5", "ext-BCMath": "*", "laravel/horizon": "^5" },
          "require-dev": { "ext-xdebug": "*" },
        }),
      );
      writeFileSync(
        join(work, "composer.lock"),
        JSON.stringify({
          packages: [
            { name: "laravel/horizon", require: { "ext-pcntl": "*", "ext-posix": "*" } },
            { name: "acme/warmer", require: { "ext-zend-opcache": "*", "ext-json": "*" } },
            { name: "acme/odd", require: { "ext-a b": "*" } },
          ],
          "packages-dev": [
            { name: "pestphp/pest-plugin-browser", require: { "ext-sockets": "*" } },
          ],
        }),
      );
    };
    const script = () => step(buildJob(planFor("railpack", "php")), "prepare")?.run ?? "";

    it("adds them to the plan's list, for railpack prepare and the build's secret", () => {
      laravel();
      const result = bash(`${fake}\n${script()}`, { BUILD_ENV: "", BUILD_SECRETS: "" });
      expect(result.status, result.output).toBe(0);
      const list = "bcmath,intl,opcache,pcntl,pdo_pgsql,posix,sockets,xdebug,zip";
      expect(readFileSync(join(work, "tmp", "calls"), "utf8")).toContain(
        ` --env RAILPACK_PHP_EXTENSIONS=${list}\n`,
      );
      expect(output()).toContain(`php_extensions=${list}\n`);
    });

    it("keeps the plan's list, saying so, when Node can't read them", () => {
      laravel();
      const failing = "node() { return 1; }";
      const result = bash(`${fake}\n${failing}\n${script()}`, { BUILD_ENV: "", BUILD_SECRETS: "" });
      expect(result.status, result.output).toBe(0);
      expect(result.output).toContain(
        "::warning::OpsCrew could not read the extensions composer.lock requires, so this build installs the plan's: intl,pdo_pgsql,zip. If composer install stops for a missing extension, put Node on the runner's PATH or run opscrew design again.",
      );
      expect(output()).toContain("php_extensions=intl,pdo_pgsql,zip\n");
    });
  });
});
