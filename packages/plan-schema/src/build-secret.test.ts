// `buildSecret: true` on an app variable (083 T8314): a secret the image's build reads as a
// BuildKit secret of its name, as a PHP app's Composer credentials (`COMPOSER_AUTH`) and a Ruby
// or JavaScript runtime's npm registry token (`NPM_TOKEN`, 085 T8508 and 086 T8603).
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  DeclaredAppSchema,
  DeployPlanSchema,
  type ImageBuilder,
  JS_RUNTIMES,
  parseArtifact,
  RUBY_RUNTIMES,
  readArtifact,
  serializeArtifact,
} from "./index";
import { setEnabledJsRuntimesForTests, setEnabledRubyRuntimesForTests } from "./testing";

setEnabledRubyRuntimesForTests(RUBY_RUNTIMES);
setEnabledJsRuntimesForTests(JS_RUNTIMES);

const PLAN_FIXTURE = path.resolve(import.meta.dirname, "__fixtures__/plan.yaml");
const basePlan = () => readArtifact("plan", PLAN_FIXTURE);

const COMPOSER_AUTH = { name: "COMPOSER_AUTH", secret: true, source: "user", buildSecret: true };
const NPM_TOKEN = { name: "NPM_TOKEN", secret: true, source: "user", buildSecret: true };
const MANAGED_CLOUD =
  "is refused with a managed cloud target: its workflow builds the image without build secrets, so COMPOSER_AUTH would never reach the build; remove buildSecret from COMPOSER_AUTH, or choose a server target";

/** The issues of `plan` as `path: message` pairs. */
function issuesOf(plan: unknown): { path: string; message: string }[] {
  return (DeployPlanSchema.safeParse(plan).error?.issues ?? []).map((issue) => ({
    path: issue.path.join("."),
    message: issue.message,
  }));
}

const VERSIONS = { php: "8.4", node: "24", ruby: "3.4" };
const buildFor = (builder: ImageBuilder, language: keyof typeof VERSIONS, fields: object = {}) => ({
  builder,
  chosen: "auto",
  reason: "For the test.",
  runtime: { language, version: VERSIONS[language] },
  probe: builder === "own-dockerfile" ? "none" : language,
  ...fields,
});

describe("app.env[].buildSecret", () => {
  it("marks a secret variable as a build secret, absent by default, and survives a round trip", async () => {
    const base = await basePlan();
    expect(base.app.env.some((variable) => variable.buildSecret !== undefined)).toBe(false);
    const parsed = DeployPlanSchema.parse({
      ...base,
      app: { ...base.app, env: [...base.app.env, COMPOSER_AUTH] },
    });
    expect(parsed.app.env.at(-1)).toEqual(COMPOSER_AUTH);
    expect(parseArtifact("plan", serializeArtifact("plan", parsed), "plan.yaml")).toEqual(parsed);
  });

  it("refuses it on a variable that is not secret, and never makes a secret a build argument", async () => {
    const base = await basePlan();
    const withEnv = (variable: object) => ({ ...base, app: { ...base.app, env: [variable] } });
    expect(issuesOf(withEnv({ ...COMPOSER_AUTH, secret: false }))).toEqual([
      {
        path: "app.env.0.buildSecret",
        message:
          "COMPOSER_AUTH is not secret, so it cannot be a build secret: a build secret is for a value that must stay out of the image. Set secret: true on it, or use buildArg for a value anyone may read.",
      },
    ]);
    expect(issuesOf(withEnv({ ...COMPOSER_AUTH, buildArg: true }))).toEqual([
      {
        path: "app.env.0.buildArg",
        message:
          "COMPOSER_AUTH is secret, so it cannot be a build argument: a build argument is recorded in the image's provenance. Remove buildArg from it.",
      },
    ]);
    expect(issuesOf(withEnv({ ...COMPOSER_AUTH, buildSecret: "yes" })).map((i) => i.path)).toEqual([
      "app.env.0.buildSecret",
    ]);
  });

  it("is accepted with the builders that can mount it: a Dockerfile of the user's, Railpack, and no builder yet", async () => {
    const base = await basePlan();
    for (const build of [
      undefined,
      buildFor("own-dockerfile", "php"),
      buildFor("own-dockerfile", "node"),
      buildFor("railpack", "php"),
      buildFor("railpack", "node"),
    ]) {
      const { build: _build, ...app } = base.app;
      const plan = {
        ...base,
        app: { ...app, ...(build === undefined ? {} : { build }), env: [COMPOSER_AUTH, NPM_TOKEN] },
      };
      expect(issuesOf(plan), build?.builder ?? "no builder").toEqual([]);
    }
  });

  it("is accepted with OpsCrew's Dockerfile only as a secret it mounts: a PHP app's COMPOSER_AUTH, a Ruby or JavaScript runtime's NPM_TOKEN", async () => {
    const base = await basePlan();
    const php = buildFor("generated-dockerfile", "php", { phpRuntime: "php-fpm" });
    const plan = (build: object, variable: object) => ({
      ...base,
      app: { ...base.app, build, env: [variable] },
    });
    expect(issuesOf(plan(php, COMPOSER_AUTH))).toEqual([]);
    const ruby = buildFor("generated-dockerfile", "ruby", { rubyRuntime: "puma" });
    expect(issuesOf(plan(ruby, NPM_TOKEN))).toEqual([]);
    expect(issuesOf(plan(ruby, COMPOSER_AUTH)).map((issue) => issue.path)).toEqual([
      "app.env.0.buildSecret",
    ]);
    for (const jsRuntime of JS_RUNTIMES) {
      const js = buildFor("generated-dockerfile", "node", { jsRuntime, probe: jsRuntime });
      expect(issuesOf(plan(js, NPM_TOKEN)), jsRuntime).toEqual([]);
      expect(issuesOf(plan(js, COMPOSER_AUTH)).map((issue) => issue.path)).toEqual([
        "app.env.0.buildSecret",
      ]);
    }
    expect(issuesOf(plan(php, NPM_TOKEN))).toEqual([
      {
        path: "app.env.0.buildSecret",
        message:
          "is refused with OpsCrew's Dockerfile: it takes the mark only for a PHP app's COMPOSER_AUTH and a Ruby or JavaScript runtime's NPM_TOKEN, which its install steps mount; build the image with your own Dockerfile, which can mount NPM_TOKEN, or remove buildSecret from NPM_TOKEN",
      },
    ]);
    // A client-exposed secret is mounted there without the mark, so the words name no missing step.
    const exposed = { ...NPM_TOKEN, name: "NEXT_PUBLIC_MAPS_KEY" };
    expect(issuesOf(plan(buildFor("generated-dockerfile", "node"), exposed))).toEqual([
      {
        path: "app.env.0.buildSecret",
        message:
          "is refused with OpsCrew's Dockerfile: it takes the mark only for a PHP app's COMPOSER_AUTH and a Ruby or JavaScript runtime's NPM_TOKEN, which its install steps mount; build the image with your own Dockerfile, which can mount NEXT_PUBLIC_MAPS_KEY, or remove buildSecret from NEXT_PUBLIC_MAPS_KEY",
      },
    ]);
    expect(issuesOf(plan(buildFor("generated-dockerfile", "node"), COMPOSER_AUTH))).toEqual([
      {
        path: "app.env.0.buildSecret",
        message:
          "is refused with OpsCrew's Dockerfile: it takes the mark only for a PHP app's COMPOSER_AUTH and a Ruby or JavaScript runtime's NPM_TOKEN, which its install steps mount; build the image with your own Dockerfile, which can mount COMPOSER_AUTH, or remove buildSecret from COMPOSER_AUTH",
      },
    ]);
  });

  it("is refused with Buildpacks, which has no secret mounts", async () => {
    const base = await basePlan();
    const plan = {
      ...base,
      app: { ...base.app, build: buildFor("buildpacks", "node"), env: [NPM_TOKEN] },
    };
    expect(issuesOf(plan)).toEqual([
      {
        path: "app.env.0.buildSecret",
        message:
          'is refused with Buildpacks: Buildpacks has no secret mounts, so NPM_TOKEN would never reach the build; set app.build.builder to "railpack" or "own-dockerfile", or remove buildSecret from NPM_TOKEN',
      },
    ]);
  });

  it("is refused where no build can read it: Cloudflare hosting, GitHub Pages, a hosting account and each managed cloud", async () => {
    const base = await basePlan();
    const { build: _build, ...app } = base.app;
    const targets = [
      {
        label: "cloudflare-workers",
        plan: {
          ...base,
          services: [],
          target: {
            provider: "cloudflare-workers",
            mode: "workers-assets",
            worker: "my-site",
            render: "static",
            notFound: "none",
            site: {
              tool: "node",
              packageManager: "pnpm",
              nodeVersion: "24",
              command: "pnpm run build",
              outputDir: "dist",
            },
          },
        },
        message:
          "is refused with Cloudflare hosting: a build secret goes to the build of the app's image, and Cloudflare hosting builds no image; remove buildSecret from COMPOSER_AUTH",
      },
      {
        label: "github-pages",
        plan: {
          ...base,
          services: [],
          dns: { ...base.dns, proxied: false },
          security: { ...base.security, wafCustomRules: false },
          target: {
            provider: "github-pages",
            mode: "pages-workflow",
            site: { tool: "hugo", command: "hugo --minify", outputDir: "public" },
          },
        },
        message:
          "is refused with GitHub Pages: a build secret goes to the build of the app's image, and GitHub Pages builds no image; remove buildSecret from COMPOSER_AUTH",
      },
      {
        label: "hosting",
        plan: {
          ...base,
          services: [],
          externalServices: [],
          security: { httpAllowedFrom: "any" },
          target: {
            provider: "hosting",
            panel: "cpanel",
            app: "php",
            webRoot: "public",
            php: { version: "8.3", via: "handler" },
          },
        },
        message:
          "is refused with a hosting account: a build secret goes to the build of the app's image, and a hosting account builds no image; remove buildSecret from COMPOSER_AUTH",
      },
      {
        label: "aws",
        plan: {
          ...base,
          services: [],
          target: {
            provider: "aws",
            mode: "aws-managed",
            region: "us-east-1",
            preset: "lean",
            compute: "lightsail-containers",
            components: {
              compute: {
                service: "lightsail-containers",
                why: "A flat-rate HTTPS container.",
                alternatives: [],
                monthlyCostUsd: 7,
                config: { power: "nano", scale: 1 },
              },
              network: {
                service: "vpc-public-strict-sg",
                why: "No NAT gateway.",
                alternatives: [],
                monthlyCostUsd: 0,
                config: { natGateway: false },
              },
            },
          },
        },
        message: MANAGED_CLOUD,
      },
      {
        label: "azure",
        plan: {
          ...base,
          services: [],
          target: {
            provider: "azure",
            mode: "azure-managed",
            region: "westeurope",
            preset: "lean",
            compute: "container-apps",
            components: {
              compute: {
                service: "container-apps",
                why: "The consumption plan with built-in HTTPS ingress.",
                alternatives: [],
                monthlyCostUsd: 8,
                config: { minReplicas: 0, maxReplicas: 3 },
              },
              network: {
                service: "vnet-private-delegation",
                why: "No NAT gateway.",
                alternatives: [],
                monthlyCostUsd: 0,
                config: { natGateway: false },
              },
            },
          },
        },
        message: MANAGED_CLOUD,
      },
      {
        label: "gcp",
        plan: {
          ...base,
          services: [],
          target: {
            provider: "gcp",
            mode: "gcp-managed",
            region: "us-central1",
            preset: "lean",
            compute: "cloud-run",
            components: {
              compute: {
                service: "cloud-run",
                why: "Scale-to-zero Cloud Run v2.",
                alternatives: [],
                monthlyCostUsd: 5,
                config: { minInstances: 0, maxInstances: 4 },
              },
              network: {
                service: "direct-vpc-egress",
                why: "Direct VPC Egress.",
                alternatives: [],
                monthlyCostUsd: 0,
                config: { cloudNat: false },
              },
            },
          },
        },
        message: MANAGED_CLOUD,
      },
    ];
    for (const { label, plan, message } of targets) {
      expect(issuesOf({ ...plan, app: { ...app, env: [] } }), `${label} baseline`).toEqual([]);
      expect(issuesOf({ ...plan, app: { ...app, env: [COMPOSER_AUTH] } }), label).toEqual([
        { path: "app.env.0.buildSecret", message },
      ]);
    }
  });

  it("is accepted on a server of the user's own, whose workflow builds the image", async () => {
    const base = await basePlan();
    const own = { provider: "own", mode: "vps-compose", arch: "amd64", access: "public" };
    expect(issuesOf({ ...base, target: own, app: { ...base.app, env: [COMPOSER_AUTH] } })).toEqual(
      [],
    );
  });
});

describe("app.env[].buildSecret in a declaration", () => {
  const declared = (variable: object) =>
    DeclaredAppSchema.safeParse({ schemaVersion: 1, app: { env: [variable] } });

  it("is accepted on a variable declared secret", () => {
    const parsed = declared({ name: "COMPOSER_AUTH", secret: true, buildSecret: true });
    expect(parsed.data?.app?.env).toEqual([
      { name: "COMPOSER_AUTH", secret: true, buildSecret: true },
    ]);
  });

  it("is refused without secret: true, with the plan's own words", () => {
    const parsed = declared({ name: "COMPOSER_AUTH", buildSecret: true });
    expect(
      parsed.error?.issues.map((issue) => ({
        path: issue.path.join("."),
        message: issue.message,
      })),
    ).toEqual([
      {
        path: "app.env.0.buildSecret",
        message:
          "COMPOSER_AUTH is not secret, so it cannot be a build secret: a build secret is for a value that must stay out of the image. Set secret: true on it, or use buildArg for a value anyone may read.",
      },
    ]);
  });
});
