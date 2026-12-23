// Feature 087, SC-8701: existing non-Elixir plans render byte-for-byte identically after adding
// `"elixir"` to `RuntimeLanguageSchema` and wiring the Elixir Mix Release renderer, Compose
// hardening, and `kamal-proxy --forward-headers`.
//
// Each rendered file is hashed with pins normalized to placeholders (`<pin:IMAGES.*>`) so routine
// pin refreshes do not churn snapshots while any unintended drift in non-Elixir plans fails fast.
import { createHash } from "node:crypto";
import {
  type AppBuild,
  type DeployPlan,
  DeployPlanSchema,
  type ProjectFacts,
} from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { designProbe, testCloudflareAccount, testContext, testPlan } from "../__fixtures__/plans";
import { renderDockerAssets } from "../docker";
import { withPinPlaceholders } from "../pin-snapshots";
import { portainerTestPlan } from "../portainer-target/__fixtures__/plans";
import { renderDeployment } from "../render";
import type { RenderedFile } from "../types";

function facts(overrides: Partial<ProjectFacts>): ProjectFacts {
  return {
    name: "shop",
    languages: ["typescript"],
    packageManager: "pnpm",
    frameworks: [],
    appKind: "fullstack",
    platformExport: { platform: "none", evidence: [] },
    build: {},
    runtimeVersions: {},
    envVars: [],
    services: [],
    docker: {},
    monorepo: false,
    appDir: ".",
    git: {},
    port: 3000,
    ...overrides,
  };
}

const NEXT_APP = facts({
  frameworks: [{ name: "next", version: "15.2.0", path: "." }],
  runtimeVersions: { node: "24" },
  build: { buildCommand: "pnpm run build", startCommand: "pnpm start" },
  services: [{ kind: "postgres", evidence: ["package.json: pg"] }],
});

const PYTHON_APP = facts({
  languages: ["python"],
  packageManager: "poetry",
  frameworks: [{ name: "django", path: "." }],
  runtimeVersions: { python: "3.14" },
  build: {
    startCommand: "gunicorn shop.wsgi --bind 0.0.0.0:8000",
    releaseCommand: "python manage.py migrate --noinput",
  },
  port: 8000,
});

const GO_APP = facts({
  languages: ["go"],
  packageManager: "none",
  appKind: "api",
  runtimeVersions: { go: "1.26" },
  port: 8080,
});

const RUBY_APP = facts({
  languages: ["ruby"],
  packageManager: "none",
  frameworks: [{ name: "rails", version: "8.0.2", path: "." }],
  runtimeVersions: { ruby: "3.4" },
  build: {
    startCommand: "bundle exec puma -C config/puma.rb",
    releaseCommand: "bin/rails db:migrate",
  },
  port: 3000,
});

interface Case {
  facts: ProjectFacts;
  language: "node" | "python" | "go" | "ruby";
  version: string;
  builder: AppBuild["builder"];
  releaseCommand?: string;
  where?: "hetzner" | "own" | "portainer";
}

const CASES: Record<string, Case> = {
  "Next.js, generated Dockerfile, Hetzner": {
    facts: NEXT_APP,
    language: "node",
    version: "24",
    builder: "generated-dockerfile",
  },
  "Django, generated Dockerfile, migrations": {
    facts: PYTHON_APP,
    language: "python",
    version: "3.14",
    builder: "generated-dockerfile",
    releaseCommand: "python manage.py migrate --noinput",
  },
  "Go, Buildpacks, own server": {
    facts: GO_APP,
    language: "go",
    version: "1.26",
    builder: "buildpacks",
    where: "own",
  },
  "Rails, Railpack, Portainer": {
    facts: RUBY_APP,
    language: "ruby",
    version: "3.4",
    builder: "railpack",
    releaseCommand: "bin/rails db:migrate",
    where: "portainer",
  },
};

function planOf(c: Case): DeployPlan {
  const base =
    c.where === "portainer"
      ? portainerTestPlan()
      : testPlan(c.where === "own" ? { provider: "own" } : {});
  return DeployPlanSchema.parse({
    ...base,
    app: {
      ...base.app,
      port: c.facts.port ?? 3000,
      healthPath: "/up",
      ...(c.releaseCommand === undefined ? {} : { releaseCommand: c.releaseCommand }),
      build: {
        builder: c.builder,
        chosen: "auto",
        reason: "SC-8701 regression",
        runtime: { language: c.language, version: c.version },
        probe: designProbe(c.builder, c.language),
      },
    },
  });
}

const CTX = testContext({ cloudflare: testCloudflareAccount() });

function reached(path: string): boolean {
  return (
    path === "Dockerfile" ||
    path === ".dockerignore" ||
    path === ".env.example" ||
    (path.startsWith("opscrew/runtime/") && path !== "opscrew/runtime/edge/compose.yaml") ||
    path.startsWith("opscrew/deploy-steps/")
  );
}

function rendered(c: Case): RenderedFile[] {
  const plan = planOf(c);
  return [
    ...renderDeployment(plan, CTX),
    ...renderDockerAssets(c.facts, {
      appPort: plan.app.port ?? 3000,
      healthPath: plan.app.healthPath ?? "/",
      app: plan.app,
      dockerfile: c.builder === "generated-dockerfile",
    }),
  ].filter((file) => reached(file.path));
}

function digests(files: RenderedFile[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const file of files) {
    expect(out, `${file.path} is rendered twice`).not.toHaveProperty(file.path);
    const hash = createHash("sha256").update(withPinPlaceholders(file.content)).digest("hex");
    out[file.path] = file.mode === undefined ? hash : `${hash} ${file.mode.toString(8)}`;
  }
  return out;
}

describe("non-Elixir plans render byte-for-byte identically after feature 087 (SC-8701)", () => {
  it("never leak Elixir runtime fields, tmpfs, read_only, or --forward-headers into non-Elixir plans", () => {
    for (const [name, c] of Object.entries(CASES)) {
      const files = rendered(c);
      const compose = files.find(
        (f) => f.path.endsWith("compose.yaml") || f.path.endsWith("stack.yaml"),
      );
      expect(compose, name).toBeDefined();
      expect(compose?.content, name).not.toContain("RELEASE_TMP");
      expect(compose?.content, name).not.toContain("RELEASE_DISTRIBUTION");
      expect(compose?.content, name).not.toContain("PHX_SERVER");
      expect(compose?.content, name).not.toContain("erl_crash.dump");
      const deployFiles = files.filter((f) => f.path.startsWith("opscrew/deploy-steps/"));
      for (const file of deployFiles) {
        expect(file.content, `${name}: ${file.path}`).not.toContain("--forward-headers");
      }
    }
  });

  it.each(Object.entries(CASES))("%s", (_name, c) => {
    const files = rendered(c);
    expect(digests(files)).toMatchSnapshot();
  });

  it("renders deterministically across repeated runs", () => {
    for (const c of Object.values(CASES)) {
      expect(rendered(c)).toEqual(rendered(c));
    }
  });

  it("renders a Node plan whose facts.languages incidentally includes elixir byte-identical to a plain Node plan", () => {
    const plainCase = CASES["Next.js, generated Dockerfile, Hetzner"] as Case;
    const plan = planOf(plainCase);
    const plainFiles = renderDockerAssets(plainCase.facts, {
      appPort: plan.app.port ?? 3000,
      healthPath: plan.app.healthPath ?? "/",
      app: plan.app,
      dockerfile: true,
    });
    const incidentalElixirFacts: ProjectFacts = {
      ...plainCase.facts,
      languages: [...plainCase.facts.languages, "elixir"],
    };
    const incidentalFiles = renderDockerAssets(incidentalElixirFacts, {
      appPort: plan.app.port ?? 3000,
      healthPath: plan.app.healthPath ?? "/",
      app: plan.app,
      dockerfile: true,
      elixirApp: {
        appName: "demo_phoenix",
        phoenix: true,
      },
    });
    expect(incidentalFiles).toEqual(plainFiles);
  });

  it("renders a build-less Node repo with incidental elixir in facts.languages byte-identical when elixirApp is absent", () => {
    const plainCase = CASES["Next.js, generated Dockerfile, Hetzner"] as Case;
    const plainFiles = renderDockerAssets(plainCase.facts, {
      appPort: 3000,
      healthPath: "/",
      dockerfile: true,
    });
    const incidentalElixirFacts: ProjectFacts = {
      ...plainCase.facts,
      languages: [...plainCase.facts.languages, "elixir"],
    };
    const incidentalFiles = renderDockerAssets(incidentalElixirFacts, {
      appPort: 3000,
      healthPath: "/",
      dockerfile: true,
    });
    expect(incidentalFiles).toEqual(plainFiles);
  });
});
