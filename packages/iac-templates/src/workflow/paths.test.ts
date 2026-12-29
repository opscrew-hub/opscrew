// biome-ignore-all lint/suspicious/noTemplateCurlyInString: GitHub Actions syntax, not JavaScript templates.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, posix } from "node:path";
import {
  type DeployPlan,
  DeployPlanSchema,
  otherAppDirs,
  writeArtifact,
} from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { CF_RANGES, testCloudflareAccount, testContext, testPlan } from "../__fixtures__/plans";
import { additionsPath } from "../edge";
import { localhostPlan } from "../edge/__fixtures__/localhost";
import { portainerTestPlan } from "../portainer-target/__fixtures__/plans";
import { previewPlan } from "../previews/__fixtures__/plans";
import { renderDeployment } from "../render";
import { type RuntimeContext, renderCompose, renderEdgeSite, renderRuntimeFiles } from "../runtime";
import { recoveryCopyPath } from "../runtime-dir";
import {
  cloudflarePlan,
  FROM_STAGING,
  HUGO_SITE,
  NUXT_SSR,
  pagesPlan,
  ssrPlan,
} from "../serverless/__fixtures__/plans";
import type { RenderContext, RenderedFile } from "../types";
import {
  inEnvironment,
  NIGHTLY,
  ofApp,
  serverPlan,
  withBuild,
  withProcesses,
} from "./__fixtures__/plans";
import { renderWorkflowFiles } from "./index";
import { renderPreviewWorkflow } from "./preview";
import { planFilePath } from "./shared";

type Step = {
  name?: string;
  uses?: string;
  run?: string;
  "working-directory"?: string;
  with?: Record<string, unknown>;
};
type Workflow = {
  on: { push?: { branches: string[]; paths: string[] }; workflow_dispatch?: unknown };
  jobs: Record<string, { steps: Step[] }>;
};

/**
 * One of GitHub's filter patterns as a regular expression: `**` matches any characters, `*` any
 * but `/`, `?` and `+` make the character before them optional or repeated, `[…]` is a set.
 */
function patternRegExp(pattern: string): RegExp {
  let source = "";
  for (let i = 0; i < pattern.length; i++) {
    const char = pattern[i] as string;
    if (char === "*" && pattern[i + 1] === "*") {
      source += ".*";
      i++;
    } else if (char === "*") {
      source += "[^/]*";
    } else if ("?+[]".includes(char)) {
      source += char;
    } else {
      source += char.replace(/[.^${}()|\\]/g, "\\$&");
    }
  }
  return new RegExp(`^${source}$`);
}

/**
 * Whether GitHub's `paths` filter `patterns` includes `file`: the last pattern that matches it
 * decides, a `!` pattern leaving it out.
 */
function included(patterns: readonly string[], file: string): boolean {
  let result = false;
  for (const pattern of patterns) {
    const negated = pattern.startsWith("!");
    if (patternRegExp(negated ? pattern.slice(1) : pattern).test(file)) result = !negated;
  }
  return result;
}

const doc = (flow: RenderedFile) => parse(flow.content) as Workflow;

/** The workflow's push filter; fails the test without one. */
function filterOf(flow: RenderedFile): string[] {
  const paths = doc(flow).on.push?.paths;
  if (paths === undefined) throw new Error(`${flow.path} has no push filter`);
  return paths;
}

/** Whether a push that changes exactly `files` starts the workflow (one included file does). */
const runs = (flow: RenderedFile, files: readonly string[]) =>
  files.some((file) => included(filterOf(flow), file));

/** Files that stand for the source code in the repository folder `dir`. */
const sources = (dir: string) =>
  ["package.json", "src/main.ts"].map((file) => (dir === "." ? file : `${dir}/${file}`));

/** The values of the build job's steps that name a source folder, and the Dockerfile. */
function sourceReads(flow: Workflow): string[] {
  const steps = Object.values(flow.jobs).flatMap((job) => job.steps);
  const reads: string[] = [];
  for (const step of steps) {
    const dir = step["working-directory"];
    if (dir !== undefined) reads.push(...sources(dir));
    // The seal's context is the checkout only for its provenance: it copies nothing from it.
    const file = String(step.with?.file ?? "");
    if (typeof step.with?.context === "string" && !file.endsWith("/seal/Dockerfile")) {
      reads.push(...sources(step.with.context));
    }
    if (file !== "" && !file.startsWith("${{")) reads.push(file);
    for (const match of (step.run ?? "").matchAll(/(?:--path|railpack prepare|find) "([^"$]+)"/g)) {
      reads.push(...sources(match[1] as string));
    }
  }
  return reads;
}

/**
 * The repository paths the rendered `flow` reads, from the workflow and the files of the
 * repository (`files`, OpsCrew's and the user's): the workflow itself; the source folders its
 * steps build in ({@link sourceReads}); every file of the repository a step names, or that lies in
 * a folder a step names (the uploaded runtime files, the Wrangler config); and the module the
 * Wrangler config names as the Worker's `main`.
 */
function readsOf(flow: RenderedFile, files: readonly RenderedFile[]): string[] {
  const workflow = doc(flow);
  const texts = Object.values(workflow.jobs)
    .flatMap((job) => job.steps)
    .flatMap((step) => [step.run ?? "", ...Object.values(step.with ?? {}).map(String)]);
  for (const script of files.filter(
    (f) => f.path.includes("/deploy-steps/") && f.path.endsWith(".sh"),
  )) {
    if (texts.some((t) => t.includes(`$GITHUB_WORKSPACE/${script.path}`)))
      texts.push(script.content);
  }
  // Repository paths with a folder: the source folders and the root's files are sourceReads'.
  const tokens = new Set(
    texts
      .flatMap((text) =>
        text
          .replaceAll("${{ github.workspace }}/", "")
          .replaceAll("$GITHUB_WORKSPACE/", "")
          .split(/[\s"']+/),
      )
      .map((token) => token.replace(/\/$/, ""))
      .filter((token) => token.includes("/") && !token.startsWith("$")),
  );
  const named = files
    .filter(
      (file) =>
        file.path !== flow.path &&
        [...tokens].some((token) => file.path === token || file.path.startsWith(`${token}/`)),
    )
    .map((file) => file.path);
  const wrangler = files.find((file) => file.path.endsWith("/wrangler.jsonc"));
  const config =
    wrangler === undefined
      ? {}
      : (JSON.parse(
          wrangler.content
            .split("\n")
            .filter((line) => !line.startsWith("//"))
            .join("\n"),
        ) as { main?: string });
  const main =
    wrangler === undefined || config.main === undefined
      ? []
      : [posix.join(posix.dirname(wrangler.path), config.main)];
  return [flow.path, ...sourceReads(workflow), ...named, ...main];
}

/**
 * The deployment `opscrew provision` renders for `plan` (on this computer, the local stack's files
 * and the local runner's workflow), and its workflow.
 */
function deployment(
  plan: DeployPlan,
  o: Pick<RenderContext, "otherAppDirs"> & { additions?: boolean } = {},
): { flow: RenderedFile; files: RenderedFile[] } {
  const ctx: RuntimeContext = {
    ...testContext({ cloudflare: testCloudflareAccount(), ...FROM_STAGING }),
    cloudflareRanges: CF_RANGES,
    localhost: { hostname: "shop.localhost" },
    ...(o.additions === true ? { additions: true } : {}),
    ...(o.otherAppDirs === undefined ? {} : { otherAppDirs: o.otherAppDirs }),
  };
  const files =
    plan.target.provider === "localhost"
      ? [
          renderCompose(plan),
          ...renderRuntimeFiles(plan, ctx),
          ...renderEdgeSite(plan, ctx),
          ...renderWorkflowFiles(plan, ctx),
        ]
      : renderDeployment(plan, ctx);
  const flow = files.find((file) => file.path === plan.cicd.workflowPath);
  if (flow === undefined) throw new Error(`no workflow at ${plan.cicd.workflowPath}`);
  // The user's own additions for the plan's proxy, when the app has them.
  const own =
    o.additions === true
      ? [{ path: additionsPath(plan), content: "", kind: "runtime" as const }]
      : [];
  return { flow, files: [...files, ...own] };
}

/** `plan` with the app's folder `dir` and the shared folders `shared`. */
function inFolder(plan: DeployPlan, dir: string, shared?: readonly string[]): DeployPlan {
  return DeployPlanSchema.parse({
    ...plan,
    app: {
      ...plan.app,
      buildContext: dir,
      ...(shared === undefined ? {} : { sharedPaths: shared }),
    },
  });
}

/** A server app with a cron job, built with Buildpacks. */
const busyServer = withProcesses(withBuild(serverPlan(), "buildpacks"), { cron: [NIGHTLY] });

/** Every target, its app at the repository root and in a folder. */
const PLANS: Record<string, DeployPlan> = {
  "a server app at the root (OpsCrew's Dockerfile)": serverPlan(),
  "a server app in a folder (Buildpacks, cron)": inFolder(busyServer, "services/api", ["libs/db"]),
  "a server app in a folder (Railpack, staging)": inEnvironment(
    inFolder(withBuild(serverPlan(), "railpack", { language: "rust" }), "services/api"),
    { name: "staging", secrets: "environment" },
  ),
  "a server app with its Dockerfile outside its folder": DeployPlanSchema.parse({
    ...inFolder(serverPlan(), "services/api"),
    app: { ...inFolder(serverPlan(), "services/api").app, dockerfile: "docker/api.Dockerfile" },
  }),
  "an app on this computer": inEnvironment(localhostPlan(), { runner: "local" }),
  "an app in a Portainer": portainerTestPlan(),
  "an app in a Portainer, in a folder": inFolder(portainerTestPlan(), "apps/web"),
  "a static site on Cloudflare at the root": cloudflarePlan(),
  "a static site on Cloudflare in a folder": cloudflarePlan({ buildContext: "sites/landing" }),
  "a server-rendered site on Cloudflare in a folder": ssrPlan({
    buildContext: "sites/shop",
    site: NUXT_SSR,
  }),
  "a site on GitHub Pages at the root": pagesPlan(),
  "a site on GitHub Pages in a folder": inFolder(pagesPlan(), "sites/docs", ["packages/ui"]),
};

describe("a deploy workflow's push filter", () => {
  it.each(Object.entries(PLANS))("covers every path the run reads: %s", (_name, plan) => {
    for (const additions of plan.target.provider === "hetzner" ? [false, true] : [false]) {
      const { flow, files } = deployment(plan, { additions });
      const filter = filterOf(flow);
      const reads = readsOf(flow, files);
      expect(reads).toContain(flow.path);
      for (const path of reads) expect(included(filter, path), path).toBe(true);
      for (const shared of plan.app.sharedPaths ?? []) {
        expect(included(filter, `${shared}/src/index.ts`), shared).toBe(true);
      }
      expect(doc(flow).on.workflow_dispatch).toBeDefined();
    }
  });

  it("covers the uploaded crontab, the additions and the Dockerfile outside the app's folder", () => {
    const server = deployment(PLANS["a server app in a folder (Buildpacks, cron)"] as DeployPlan, {
      additions: true,
    });
    const reads = readsOf(server.flow, server.files);
    expect(reads).toEqual(
      expect.arrayContaining([
        "opscrew/runtime/compose.yaml",
        "opscrew/runtime/crontab",
        "opscrew/runtime/edge/compose.yaml",
        "opscrew/proxy/additions.caddy",
        "services/api/package.json",
      ]),
    );
    const outside = deployment(
      PLANS["a server app with its Dockerfile outside its folder"] as DeployPlan,
    );
    expect(readsOf(outside.flow, outside.files)).toContain("docker/api.Dockerfile");
    expect(included(filterOf(outside.flow), "docker/api.Dockerfile")).toBe(true);
  });

  it("covers the Wrangler config and the server-rendered site's headers wrapper", () => {
    const ssr = deployment(PLANS["a server-rendered site on Cloudflare in a folder"] as DeployPlan);
    expect(readsOf(ssr.flow, ssr.files)).toEqual(
      expect.arrayContaining([
        "opscrew/cloudflare/wrangler.jsonc",
        "opscrew/cloudflare/headers-entry.js",
      ]),
    );
  });

  it("deploys for a change to the environment's plan file on supported targets only (FR-12104)", () => {
    const staging = (plan: DeployPlan) => inEnvironment(plan, { name: "staging" });
    const forgejo = DeployPlanSchema.parse({
      ...serverPlan(),
      cicd: {
        ...serverPlan().cicd,
        provider: "forgejo-actions",
        registry: "forgejo-registry",
        workflowPath: undefined,
      },
    });
    const gitea = DeployPlanSchema.parse({
      ...serverPlan(),
      cicd: {
        ...serverPlan().cicd,
        provider: "gitea-actions",
        registry: "gitea-registry",
        workflowPath: undefined,
      },
    });
    const supported = [
      serverPlan(),
      inFolder(serverPlan(), "services/api"),
      staging(serverPlan()),
      staging(inFolder(serverPlan(), "services/api")),
      forgejo,
      gitea,
      cloudflarePlan(),
      cloudflarePlan({ buildContext: "sites/landing" }),
      pagesPlan(),
      inFolder(pagesPlan(), "sites/docs"),
    ];
    for (const plan of supported) {
      const { flow } = deployment(plan);
      const filter = filterOf(flow);
      const ownPlan = planFilePath(plan);
      expect(filter, `${flow.path} contains ${ownPlan}`).toContain(ownPlan);
      expect(filter.at(-1), `${flow.path} ends with recovery copy`).toBe(recoveryCopyPath(plan));
      expect(runs(flow, [ownPlan]), `${flow.path} ${ownPlan}`).toBe(true);
      const otherEnv =
        ownPlan === "opscrew/plan.yaml"
          ? "opscrew/environments/staging/plan.yaml"
          : "opscrew/plan.yaml";
      expect(runs(flow, [otherEnv]), `${flow.path} ${otherEnv}`).toBe(false);
      expect(runs(flow, ["opscrew/apps/other/plan.yaml"]), `${flow.path} other app`).toBe(false);
      expect(runs(flow, ["opscrew/infra/prod/main.tf"]), `${flow.path} infra`).toBe(false);
    }

    // Unsupported targets keep their workflows byte-identical without planFilePath.
    const ownSwarm = DeployPlanSchema.parse({
      ...testPlan({ provider: "own" }),
      target: {
        provider: "own",
        mode: "vps-compose",
        arch: "amd64",
        access: "public",
        swarm: true,
      },
    });
    for (const plan of [
      PLANS["an app on this computer"] as DeployPlan,
      portainerTestPlan(),
      inFolder(portainerTestPlan(), "apps/web"),
      ownSwarm,
    ]) {
      const { flow } = deployment(plan);
      expect(filterOf(flow), `${plan.target.provider} has no plan.yaml`).not.toContain(
        planFilePath(plan),
      );
      expect(runs(flow, [planFilePath(plan)]), `${plan.target.provider} skips plan.yaml`).toBe(
        false,
      );
    }
  });

  it("deploys for a change to the environment's app values alone (its recovery copy)", () => {
    const staging = (plan: DeployPlan) => inEnvironment(plan, { name: "staging" });
    for (const [plan, copy] of [
      [serverPlan(), "opscrew/secrets.sops.json"],
      [inFolder(serverPlan(), "services/api"), "opscrew/secrets.sops.json"],
      [staging(serverPlan()), "opscrew/environments/staging/secrets.sops.json"],
      [
        staging(inFolder(serverPlan(), "services/api")),
        "opscrew/environments/staging/secrets.sops.json",
      ],
      [portainerTestPlan(), "opscrew/secrets.sops.json"],
      [cloudflarePlan({ buildContext: "sites/landing" }), "opscrew/secrets.sops.json"],
    ] as const) {
      const { flow } = deployment(plan);
      expect(runs(flow, [copy]), `${flow.path} ${copy}`).toBe(true);
      // Another environment's copy is not this one's.
      const other =
        copy === "opscrew/secrets.sops.json"
          ? "opscrew/environments/staging/secrets.sops.json"
          : "opscrew/secrets.sops.json";
      expect(runs(flow, [other]), `${flow.path} ${other}`).toBe(false);
    }
  });

  it("covers the repository root's files but Markdown for a Node.js site in a folder", () => {
    const root = [
      "package.json",
      "pnpm-lock.yaml",
      "pnpm-workspace.yaml",
      ".npmrc",
      "tsconfig.base.json",
      "turbo.json",
    ];
    // Markdown at the root, and anything in a folder no app uses.
    const elsewhere = ["README.md", "CHANGELOG.md", "docs/setup.md", "scripts/release.sh"];
    for (const plan of [
      PLANS["a server-rendered site on Cloudflare in a folder"] as DeployPlan,
      PLANS["a site on GitHub Pages in a folder"] as DeployPlan,
    ]) {
      const flow = deployment(plan).flow;
      for (const file of root) expect(included(filterOf(flow), file), file).toBe(true);
      for (const file of elsewhere) expect(included(filterOf(flow), file), file).toBe(false);
      // A Markdown file in the site's own folder is the site's.
      expect(included(filterOf(flow), `${plan.app.buildContext}/README.md`)).toBe(true);
    }
    // A build that reads only its folder: Hugo's, and an image built from the folder.
    for (const plan of [
      cloudflarePlan({ buildContext: "sites/blog", site: HUGO_SITE }),
      PLANS["a server app in a folder (Buildpacks, cron)"] as DeployPlan,
    ]) {
      const flow = deployment(plan).flow;
      for (const file of ["tsconfig.base.json", "package.json"]) {
        expect(included(filterOf(flow), file), file).toBe(false);
      }
    }
  });

  it("takes a file in app.sharedPaths as well as a folder, and the repository root as every path", () => {
    const site = cloudflarePlan({ site: HUGO_SITE });
    const shared = deployment(
      inFolder(site, "sites/blog", ["config/hugo.toml", "./themes/", "brand"]),
    ).flow;
    for (const file of ["config/hugo.toml", "themes/ananke/layouts/x.html", "brand/logo.svg"]) {
      expect(included(filterOf(shared), file), file).toBe(true);
    }
    for (const file of ["config/other.toml", "brandkit/logo.svg", "src/main.ts"]) {
      expect(included(filterOf(shared), file), file).toBe(false);
    }
    const everything = deployment(inFolder(site, "sites/blog", ["."])).flow;
    expect(filterOf(everything)).toContain("**");
    for (const file of ["src/main.ts", "README.md", "opscrew/infra/prod/main.tf"]) {
      expect(included(filterOf(everything), file), file).toBe(true);
    }
  });

  it("leaves a promoted environment's dispatch as it is, with no push trigger", () => {
    const promote = { from: "promote", source: "staging" } as const;
    for (const plan of [
      inEnvironment(serverPlan(), { deploySource: promote, secrets: "environment" }),
      cloudflarePlan({ promotedFrom: "staging" }),
    ]) {
      const on = doc(deployment(plan).flow).on;
      expect(on.push).toBeUndefined();
      expect(Object.keys(on)).toEqual(["workflow_dispatch"]);
    }
  });
});

describe("two apps in one repository", () => {
  /** Changes that deploy no app: lock files, reports, other environments' and apps' OpsCrew files. */
  const OPSCREW_ONLY = [
    "opscrew/infra/prod/.terraform.lock.hcl",
    "opscrew/infra/docs/.terraform.lock.hcl",
    "opscrew/SECURITY_SCAN.md",
    "opscrew/apps/docs/ARCHITECTURE.md",
    "opscrew/environments/staging/plan.yaml",
  ];

  describe("both in folders, sharing a workspace package", () => {
    const shared = ["packages/ui"];
    const landing = deployment(
      inFolder(cloudflarePlan({ site: NUXT_SSR, render: "ssr" }), "sites/landing", shared),
      { otherAppDirs: ["sites/docs"] },
    );
    const docs = deployment(ofApp(inFolder(pagesPlan(), "sites/docs", shared), "docs"), {
      otherAppDirs: ["sites/landing"],
    });

    it("covers what each run reads", () => {
      for (const app of [landing, docs]) {
        for (const path of readsOf(app.flow, app.files)) {
          expect(included(filterOf(app.flow), path), `${app.flow.path}: ${path}`).toBe(true);
        }
      }
    });

    it("deploys neither for a change to OpsCrew's files that no run reads", () => {
      for (const app of [landing, docs]) expect(runs(app.flow, OPSCREW_ONLY)).toBe(false);
      expect(runs(docs.flow, ["opscrew/plan.yaml"])).toBe(false);
    });

    it("deploys only the app whose folder or workflow changed", () => {
      expect(runs(landing.flow, ["sites/docs/src/pages/index.astro"])).toBe(false);
      expect(runs(docs.flow, ["sites/docs/src/pages/index.astro"])).toBe(true);
      expect(runs(landing.flow, [docs.flow.path])).toBe(false);
      expect(runs(docs.flow, [landing.flow.path])).toBe(false);
      expect(runs(landing.flow, [landing.flow.path])).toBe(true);
    });

    it("deploys both for a change to the workspace package they share", () => {
      for (const app of [landing, docs]) {
        expect(runs(app.flow, ["packages/ui/src/button.ts"])).toBe(true);
      }
    });
  });

  describe("the first at the repository root, the other in a folder", () => {
    const root = deployment(inFolder(serverPlan(), ".", ["sites/docs/brand"]), {
      otherAppDirs: ["sites/docs"],
    });
    const docs = deployment(ofApp(cloudflarePlan({ buildContext: "sites/docs" }), "docs"), {
      otherAppDirs: ["."],
    });

    it("covers what each run reads", () => {
      for (const app of [root, docs]) {
        for (const path of readsOf(app.flow, app.files)) {
          expect(included(filterOf(app.flow), path), `${app.flow.path}: ${path}`).toBe(true);
        }
      }
    });

    it("deploys neither for a change to OpsCrew's files that no run reads", () => {
      for (const app of [root, docs]) expect(runs(app.flow, OPSCREW_ONLY)).toBe(false);
    });

    it("leaves the other app's folder and workflow out of the root app's", () => {
      expect(filterOf(root.flow)).toEqual([
        "**",
        "!opscrew/**",
        "!.github/workflows/opscrew-deploy*.yml",
        "!.github/workflows/opscrew-preview*.yml",
        "!sites/docs/**",
        "sites/docs/brand",
        "sites/docs/brand/**",
        "Dockerfile",
        "opscrew/runtime/compose.yaml",
        "opscrew/runtime/edge/**",
        "opscrew/plan.yaml",
        "opscrew/deploy-steps/**",
        ".github/workflows/opscrew-deploy.yml",
        "opscrew/secrets.sops.json",
      ]);
      expect(runs(root.flow, ["sites/docs/src/index.md", docs.flow.path])).toBe(false);
      expect(runs(docs.flow, ["opscrew/plan.yaml"])).toBe(false);
      expect(runs(root.flow, [".github/workflows/opscrew-preview.yml"])).toBe(false);
      expect(runs(docs.flow, ["sites/docs/src/index.md"])).toBe(true);
      expect(runs(root.flow, ["src/server.ts"])).toBe(true);
      expect(runs(docs.flow, ["src/server.ts", root.flow.path])).toBe(false);
    });

    it("deploys the root app too for its shared folder inside the other app's", () => {
      expect(runs(root.flow, ["sites/docs/brand/logo.svg"])).toBe(true);
      expect(runs(docs.flow, ["sites/docs/brand/logo.svg"])).toBe(true);
    });

    it("never leaves out a folder the root app shares in whole, or another app at the root", () => {
      const whole = deployment(inFolder(serverPlan(), ".", ["sites"]), {
        otherAppDirs: ["sites/docs", "."],
      });
      expect(filterOf(whole.flow)).not.toContain("!sites/docs/**");
      expect(filterOf(whole.flow)).not.toContain("!./**");
      expect(runs(whole.flow, ["sites/docs/src/index.md"])).toBe(true);
    });
  });
});

describe("nested apps built from the repository root", () => {
  /**
   * The first app at the root, `web` in `site` and `admin` in `site/admin`, both built from the
   * root with their Dockerfiles: each app's deployment with the other folders the repository's
   * records give it (`otherAppDirs`).
   */
  async function nested() {
    const root = await mkdtemp(join(tmpdir(), "opscrew-nested-"));
    try {
      for (const [key, dir] of [
        ["web", "site"],
        ["admin", "site/admin"],
      ] as const) {
        await writeArtifact("app", join(root, "opscrew", "apps", key, "app.yaml"), {
          schemaVersion: 1,
          dir,
        });
      }
      const app = async (key: string, dir: string) => {
        const base = ofApp(serverPlan(), key);
        const plan = DeployPlanSchema.parse({
          ...base,
          app: { ...base.app, dockerfile: `${dir}/Dockerfile` },
        });
        return deployment(plan, { otherAppDirs: await otherAppDirs({ root, app: key }) });
      };
      return { web: await app("web", "site"), admin: await app("admin", "site/admin") };
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }

  it("deploys an app for a change to its own source inside another app's folder", async () => {
    const { web, admin } = await nested();
    expect(runs(admin.flow, ["site/admin/src/x.ts"])).toBe(true);
    expect(runs(web.flow, ["site/admin/src/x.ts"])).toBe(false);
    expect(runs(web.flow, ["site/src/x.ts"])).toBe(true);
    for (const app of [web, admin]) {
      for (const path of readsOf(app.flow, app.files)) {
        expect(included(filterOf(app.flow), path), `${app.flow.path}: ${path}`).toBe(true);
      }
    }
  });
});

describe("GitHub's path matching in these tests", () => {
  it("follows GitHub's rules: * stays in a folder, ** crosses folders, the last match decides", () => {
    expect(included(["docs/*"], "docs/a.md")).toBe(true);
    expect(included(["docs/*"], "docs/a/b.md")).toBe(false);
    expect(included(["docs/**"], "docs/a/b.md")).toBe(true);
    expect(included(["**"], ".npmrc")).toBe(true);
    expect(included(["**", "!docs/**"], "docs/a.md")).toBe(false);
    expect(included(["**", "!docs/**", "docs/keep/**"], "docs/keep/a.md")).toBe(true);
    expect(included(["!docs/**", "**"], "docs/a.md")).toBe(true);
    expect(
      included(
        [".github/workflows/opscrew-deploy*.yml"],
        ".github/workflows/opscrew-deploy-docs.yml",
      ),
    ).toBe(true);
    expect(included(["**.js?"], "a/b.j")).toBe(true);
  });
});

describe("the plan's skip list (cicd.skipPaths)", () => {
  /** `plan` with `cicd.skipPaths` set to `skipPaths`, or without the field for `undefined`. */
  function skipping(plan: DeployPlan, skipPaths: readonly string[] | undefined): DeployPlan {
    const { skipPaths: _, ...cicd } = plan.cicd;
    return DeployPlanSchema.parse({
      ...plan,
      cicd: skipPaths === undefined ? cicd : { ...cicd, skipPaths },
    });
  }

  /** A PHP app on a hosting account: a cPanel account, or an SFTP-only host, as staging's plan. */
  function hostingPlan(panel: "cpanel" | "sftp"): DeployPlan {
    const base = serverPlan();
    const plan = DeployPlanSchema.parse({
      ...base,
      target: {
        provider: "hosting",
        panel,
        webRoot: "public",
        app: "php",
        php: { version: "8.3", via: panel === "sftp" ? "account" : "multiphp" },
      },
      services: [],
      externalServices: [],
      dns: { provider: "none", domain: "shop.example.com", proxied: false, www: false },
      security: { ...base.security, httpAllowedFrom: "any" },
    });
    return inEnvironment(plan, { name: "staging", secrets: "environment" });
  }

  /** A server app deployed by Forgejo Actions. */
  function forgejoPlan(): DeployPlan {
    const base = testPlan({ domain: "shop.example.com" });
    return DeployPlanSchema.parse({
      ...base,
      cicd: {
        ...base.cicd,
        provider: "forgejo-actions",
        registry: "forgejo-registry",
        workflowPath: undefined,
      },
    });
  }

  it("puts a root app's entries after the other apps' folders and before what the run reads", () => {
    const plan = skipping(inFolder(serverPlan(), ".", ["sites/docs/brand"]), ["docs/**", "*.md"]);
    const { flow } = deployment(plan, { otherAppDirs: ["sites/docs"] });
    expect(filterOf(flow)).toEqual([
      "**",
      "!opscrew/**",
      "!.github/workflows/opscrew-deploy*.yml",
      "!.github/workflows/opscrew-preview*.yml",
      "!sites/docs/**",
      "!docs/**",
      "!*.md",
      "sites/docs/brand",
      "sites/docs/brand/**",
      "Dockerfile",
      "opscrew/runtime/compose.yaml",
      "opscrew/runtime/edge/**",
      "opscrew/plan.yaml",
      "opscrew/deploy-steps/**",
      ".github/workflows/opscrew-deploy.yml",
      "opscrew/secrets.sops.json",
    ]);
    expect(runs(flow, ["docs/setup.md", "README.md"])).toBe(false);
    expect(runs(flow, ["src/server.ts"])).toBe(true);
  });

  it("puts a folder app's entries after its folder and before what the run reads", () => {
    const plan = skipping(inFolder(serverPlan(), "services/api"), ["services/api/docs/**"]);
    const filter = filterOf(deployment(plan).flow);
    expect(filter.slice(0, 2)).toEqual(["services/api/**", "!services/api/docs/**"]);
    expect(filter.slice(2).every((entry) => !entry.startsWith("!"))).toBe(true);
    expect(filter.at(-1)).toBe("opscrew/secrets.sops.json");
    expect(included(filter, "services/api/docs/a.md")).toBe(false);
    expect(included(filter, "services/api/src/main.ts")).toBe(true);
  });

  it("skips a dot-folder and a dotfile, each entry quoted", () => {
    const plan = skipping(serverPlan(), [".github/ISSUE_TEMPLATE/**", ".dockerignore", "*.md"]);
    const { flow } = deployment(plan);
    expect(runs(flow, [".github/ISSUE_TEMPLATE/bug.md", ".dockerignore", "README.md"])).toBe(false);
    expect(runs(flow, [flow.path])).toBe(true);
    expect(runs(flow, ["Dockerfile"])).toBe(true);
    for (const entry of ['"!.github/ISSUE_TEMPLATE/**"', '"!.dockerignore"', '"!*.md"']) {
      expect(flow.content).toContain(`      - ${entry}\n`);
    }
  });

  it("keeps a skip entry that equals one of the run's own patterns, in both places", () => {
    // A Node.js site in a folder reads the root's files but Markdown (`*`, `!*.md`).
    const site = skipping(PLANS["a site on GitHub Pages in a folder"] as DeployPlan, ["*.md"]);
    const filter = filterOf(deployment(site).flow);
    expect(filter.slice(0, 2)).toEqual(["sites/docs/**", "!*.md"]);
    expect(filter.slice(filter.indexOf("*"))).toContain("!*.md");
    expect(included(filter, "README.md")).toBe(false);
    expect(included(filter, "package.json")).toBe(true);
    // A root app that shares the whole repository reads every path, listed or not.
    const whole = skipping(inFolder(serverPlan(), ".", ["."]), ["docs/**"]);
    const { flow } = deployment(whole);
    expect(filterOf(flow).indexOf("**", 1)).toBeGreaterThan(filterOf(flow).indexOf("!docs/**"));
    expect(runs(flow, ["docs/setup.md"])).toBe(true);
  });

  /** The deploy workflow of `plan`; a hosting account's has no deployment to render around it. */
  const workflowOf = (plan: DeployPlan) =>
    plan.target.provider === "hosting"
      ? renderWorkflowFiles(plan, testContext())[0]
      : deployment(plan).flow;
  const pushFilter = (plan: DeployPlan) => filterOf(workflowOf(plan));

  /** Every caller of the filter, with the paths of its workflow's push (or pull request). */
  const CALLERS: Record<string, { plan: DeployPlan; paths: (plan: DeployPlan) => string[] }> = {
    ...Object.fromEntries(
      Object.entries(PLANS).map(([name, plan]) => [name, { plan, paths: pushFilter }]),
    ),
    "a non-prod environment": {
      plan: inEnvironment(serverPlan(), { name: "staging", secrets: "environment" }),
      paths: pushFilter,
    },
    "a hosting panel": { plan: hostingPlan("cpanel"), paths: pushFilter },
    "an SFTP-only host": { plan: hostingPlan("sftp"), paths: pushFilter },
    "a Forgejo workflow": { plan: forgejoPlan(), paths: pushFilter },
    "a preview's pull request": {
      plan: previewPlan({ secrets: "environment" }),
      paths: (plan) => {
        const flow = parse(renderPreviewWorkflow(plan, testContext()).content) as {
          on: { pull_request: { paths: string[] } };
        };
        return flow.on.pull_request.paths;
      },
    },
  };

  it.each(Object.entries(CALLERS))(
    "keeps every path the run reads after the last skip entry: %s",
    (name, { plan, paths }) => {
      const before = paths(plan);
      const after = paths(skipping(plan, ["**"]));
      // A root app's filter starts from every path and its leave-outs; a folder app's from its folder.
      const start = before[0] === "**" ? before.findLastIndex((p) => p.startsWith("!")) + 1 : 1;
      expect(after).toEqual([...before.slice(0, start), "!**", ...before.slice(start)]);
      const rest = after.slice(start + 1);
      expect(rest.length).toBeGreaterThan(0);
      if (name !== "a preview's pull request") expect(rest.at(-1)).toBe(recoveryCopyPath(plan));
    },
  );

  it("renders the same workflow without the field and with an empty list", () => {
    for (const { plan } of Object.values(CALLERS)) {
      const flow = (skipPaths?: readonly string[]) => workflowOf(skipping(plan, skipPaths)).content;
      expect(flow([])).toBe(flow(undefined));
    }
  });
});
