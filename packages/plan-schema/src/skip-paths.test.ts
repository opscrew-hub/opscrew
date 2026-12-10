import { describe, expect, it } from "vitest";
import { DeployPlanSchema } from "./index";

function basePlan(cicd: Record<string, unknown>, target?: Record<string, unknown>) {
  return {
    schemaVersion: 1,
    createdAt: "2026-12-09T00:00:00.000Z",
    updatedAt: "2026-12-09T00:00:00.000Z",
    app: { name: "shop", port: 3000, healthPath: "/health", env: [] },
    target: target ?? {
      provider: "hetzner",
      mode: "vps-compose",
      location: "nbg1",
      serverType: "cx23",
      backups: true,
    },
    services: [],
    externalServices: [],
    cost: {
      monthly: { amount: 5, currency: "EUR" },
      breakdown: [{ item: "server", monthly: { amount: 5, currency: "EUR" } }],
      pricesIncludeVat: false,
      source: "static",
      asOf: "2026-12-09T00:00:00.000Z",
    },
    codeChanges: [],
    infra: {},
    dns: { provider: "none", proxied: false },
    cicd: { provider: "github-actions", branch: "main", ...cicd },
    security: {},
  };
}

/** The issues the parse reports on `cicd.skipPaths` (and below it). */
function skipIssues(
  cicd: Record<string, unknown>,
  target?: Record<string, unknown>,
): { path: string; message: string }[] {
  const result = DeployPlanSchema.safeParse(basePlan(cicd, target));
  return (result.error?.issues ?? [])
    .filter((i) => i.path[0] === "cicd" && i.path[1] === "skipPaths")
    .map((i) => ({ path: i.path.join("."), message: i.message }));
}

const PLATFORMS = {
  "gitlab-ci": {},
  "azure-pipelines": { registryHost: "acmeshop.azurecr.io" },
  "bitbucket-pipelines": { registry: "bitbucket-packages" },
} as const;

describe("cicd.skipPaths (077)", () => {
  it("is optional and absent by default", () => {
    expect(DeployPlanSchema.parse(basePlan({})).cicd.skipPaths).toBeUndefined();
  });

  it("keeps patterns exactly as written", () => {
    const skipPaths = [
      "docs/**",
      "*.md",
      "**/*.md",
      ".github/ISSUE_TEMPLATE/**",
      ".dockerignore",
      "docs/..md",
      "a..b/c",
    ];
    expect(DeployPlanSchema.parse(basePlan({ skipPaths })).cicd.skipPaths).toEqual(skipPaths);
  });

  it("refuses an empty entry", () => {
    expect(skipIssues({ skipPaths: [""] })).toEqual([
      {
        path: "cicd.skipPaths.0",
        message: "must not be empty: write a path pattern such as `docs/**`, or remove the entry",
      },
    ]);
  });

  it("refuses a leading `!`", () => {
    expect(skipIssues({ skipPaths: ["!docs/**"] })).toEqual([
      { path: "cicd.skipPaths.0", message: "leave out the `!`: OpsCrew adds it" },
    ]);
  });

  it("refuses a leading `/`", () => {
    expect(skipIssues({ skipPaths: ["/docs/**"] })).toEqual([
      {
        path: "cicd.skipPaths.0",
        message: "write it from the repository root without the leading `/`, such as `docs/**`",
      },
    ]);
  });

  it("refuses a leading `./`", () => {
    expect(skipIssues({ skipPaths: ["./docs/**"] })).toEqual([
      {
        path: "cicd.skipPaths.0",
        message: "write it from the repository root without the leading `./`, such as `docs/**`",
      },
    ]);
  });

  it("refuses `..` as a whole segment", () => {
    for (const entry of ["..", "../docs/**", "docs/..", "docs/../src", "a/**/../b"]) {
      expect(skipIssues({ skipPaths: [entry] }), entry).toEqual([
        {
          path: "cicd.skipPaths.0",
          message:
            "a path inside the repository can't contain `..`: write it from the repository root",
        },
      ]);
    }
  });

  it("refuses more than 100 entries", () => {
    const skipPaths = Array.from({ length: 101 }, (_, i) => `docs/${i}/**`);
    expect(skipIssues({ skipPaths })).toEqual([
      {
        path: "cicd.skipPaths",
        message:
          "list at most 100 paths; a folder pattern such as `docs/**` covers everything in it",
      },
    ]);
    expect(skipIssues({ skipPaths: skipPaths.slice(0, 100) })).toEqual([]);
  });

  it("is accepted on GitHub, Forgejo and Gitea Actions", () => {
    for (const provider of ["github-actions", "forgejo-actions", "gitea-actions"]) {
      const parsed = DeployPlanSchema.safeParse(basePlan({ provider, skipPaths: ["docs/**"] }));
      expect(parsed.success, provider).toBe(true);
    }
  });

  it("refuses a non-empty list on GitLab, Azure and Bitbucket pipelines, naming the platform", () => {
    const names = {
      "gitlab-ci": "GitLab CI",
      "azure-pipelines": "Azure Pipelines",
      "bitbucket-pipelines": "Bitbucket Pipelines",
    };
    for (const [provider, extra] of Object.entries(PLATFORMS)) {
      const name = names[provider as keyof typeof names];
      expect(skipIssues({ provider, ...extra, skipPaths: ["docs/**"] }), provider).toEqual([
        {
          path: "cicd.skipPaths",
          message: `can't be used with cicd.provider "${provider}": OpsCrew's ${name} pipeline doesn't filter pushes by path, so it can't skip these paths there. cicd.skipPaths works only on GitHub Actions and Forgejo or Gitea Actions; remove it`,
        },
      ]);
    }
  });

  it("accepts an empty list everywhere", () => {
    const providers = {
      "github-actions": {},
      "forgejo-actions": {},
      "gitea-actions": {},
      ...PLATFORMS,
    };
    for (const [provider, extra] of Object.entries(providers)) {
      const parsed = DeployPlanSchema.safeParse(basePlan({ provider, ...extra, skipPaths: [] }));
      expect(parsed.success, provider).toBe(true);
      expect(parsed.data?.cicd.skipPaths).toEqual([]);
    }
  });
});
