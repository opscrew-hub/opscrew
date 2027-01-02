import { readFileSync } from "node:fs";
import {
  CICD_HOSTS,
  CICD_PROVIDERS,
  type CicdProvider,
  type DeployPlan,
  DeployPlanSchema,
} from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { noWebProcessPlan, testContext, testPlan, testServices } from "../__fixtures__/plans";
import { renderCheck } from "../check";
import { additionsPath } from "../edge";
import type { RuntimeContext } from "../runtime";
import { POSTGRES_COMPANION, withOwnDatabase } from "./__fixtures__/own-database";
import { localhostPlan, NIGHTLY, serverPlan, splitPlan, withProcesses } from "./__fixtures__/plans";
import { scalingPlan } from "./__fixtures__/scaling";
import { renderWorkflowFiles } from "./index";
import { deployShortfalls, isPipelineFile, pipelineScripts, pipelineSets } from "./set";

describe("pipelineScripts", () => {
  it("finds each script a pipeline runs once, however it is run", () => {
    const text = [
      '      - run: exec bash -euo pipefail "$GITHUB_WORKSPACE/opscrew/deploy-steps/deploy-upload.sh"',
      '      - run: exec bash -euo pipefail "$GITHUB_WORKSPACE/opscrew/deploy-steps/deploy-upload.sh"',
      "      - run: node opscrew/check/check.mjs run",
      "        sh ./opscrew/steps/a.sh",
      `        bash "\${CI_PROJECT_DIR}/opscrew/steps/b.sh"`,
      "      # bash opscrew/steps/commented.sh",
      "      - run: cat opscrew/compose.yaml",
      '          - "opscrew/deploy-steps/deploy-upload.sh"',
    ].join("\n");
    expect(pipelineScripts(text)).toEqual([
      "opscrew/deploy-steps/deploy-upload.sh",
      "opscrew/check/check.mjs",
      "opscrew/steps/a.sh",
      "opscrew/steps/b.sh",
    ]);
  });
});

describe("pipelineSets", () => {
  it("puts a deploy workflow, its step scripts and their Git attributes together", () => {
    const files = renderWorkflowFiles(serverPlan(), testContext());
    const infra = { path: "opscrew/infra/prod/main.tf", content: "", kind: "infra" as const };
    const sets = pipelineSets([...files, infra]);
    expect(sets).toHaveLength(1);
    expect(sets[0]?.files.map((file) => file.path).sort()).toEqual(
      files.map((file) => file.path).sort(),
    );
    expect(files.length).toBeGreaterThan(2);
  });

  it("puts the scheduled check's script and its settings with its workflow", () => {
    const base = testPlan({ domain: "example.com" });
    const plan = DeployPlanSchema.parse({ ...base, observability: { check: { enabled: true } } });
    const files = renderCheck({
      plans: [plan],
      repo: { owner: "example-org", name: "example-app", public: true },
    });
    const [set] = pipelineSets(files);
    expect(set?.files.map((file) => file.path)).toEqual(
      expect.arrayContaining(["opscrew/check/check.mjs", "opscrew/check/check.json"]),
    );
  });

  it.each(["github-actions", "gitlab-ci", "forgejo-actions", "gitea-actions"] as const)(
    "puts the reader of encrypted files with the pipeline of %s that starts it (127)",
    (provider) => {
      const base = onHost(serverPlan(), provider);
      const plan = DeployPlanSchema.parse({
        ...base,
        environment: {
          ...base.environment,
          runner: "server",
          encryptedEnvFile: ".env.production",
        },
      });
      const files = renderWorkflowFiles(plan, testContext());
      const reader = "opscrew/deploy-steps/read-encrypted.mjs";
      const [set] = pipelineSets(files);
      expect(pipelineScripts(set?.files[0]?.content ?? "")).toContain(reader);
      expect(set?.files.map((file) => file.path)).toContain(reader);
    },
  );

  it("keeps a pipeline that runs no script of the repository to itself", () => {
    const files = renderWorkflowFiles(onHost(serverPlan(), "gitlab-ci"), testContext());
    expect(pipelineSets(files).map((set) => set.files.length)).toEqual([1]);
  });
});

/** The registry a plan on `provider` needs, where GitHub's isn't one it can take. */
const REGISTRY: Record<CicdProvider, Record<string, string>> = {
  "github-actions": {},
  "gitlab-ci": { registry: "gitlab-registry" },
  "forgejo-actions": { registry: "forgejo-registry" },
  "gitea-actions": { registry: "gitea-registry" },
  "azure-pipelines": { registry: "acr", registryHost: "acmeshop.azurecr.io" },
  "bitbucket-pipelines": { registry: "bitbucket-packages" },
};

/** `plan` on another Git host. */
function onHost(plan: DeployPlan, provider: CicdProvider): DeployPlan {
  return DeployPlanSchema.parse({
    ...plan,
    cicd: { ...plan.cicd, workflowPath: undefined, provider, ...REGISTRY[provider] },
  });
}

const edited = (plan: DeployPlan, more: Record<string, unknown>) =>
  DeployPlanSchema.parse({ ...plan, ...more });

/** The two workers of the plan the kept files were written for. */
const WORKERS = [
  { name: "mailer", command: "node mailer.js", memoryMb: 128 },
  { name: "reports", command: "node reports.js", memoryMb: 128 },
];
const NOW = { originTls: false, additions: false };
const textOf = (plan: DeployPlan, more: Partial<RuntimeContext> = {}) =>
  renderWorkflowFiles(plan, { ...testContext(), ...more })
    .map((file) => file.content)
    .join("\n");

describe("deployShortfalls", () => {
  const everywhere: [string, DeployPlan][] = [
    ["a server with a database", serverPlan()],
    [
      "workers and a scheduled job",
      withProcesses(serverPlan(), { workers: WORKERS, cron: [NIGHTLY] }),
    ],
    ["several servers", splitPlan()],
    ["an app without a website", noWebProcessPlan({ postgres: true })],
    [
      "a login for the site",
      edited(serverPlan(), {
        security: { ...serverPlan().security, basicAuth: { username: "team" } },
      }),
    ],
    ["encrypted data", edited(serverPlan(), { dataEncryption: { backing: "file", sizeGb: 20 } })],
    [
      "a companion the release command needs",
      withOwnDatabase(noWebProcessPlan(), {
        volumes: [{ name: "pgdata", dir: "pgdata" }],
        companions: [
          {
            name: "pg",
            image: POSTGRES_COMPANION,
            memoryMb: 256,
            volumes: [{ volume: "pgdata", target: "/data" }],
          },
        ],
      }),
    ],
  ];
  const hosts = Object.keys(CICD_HOSTS) as CicdProvider[];
  // Azure Pipelines and Bitbucket name the server in the file.
  const pinnedTarget = {
    host: "198.51.100.10",
    knownHosts: "198.51.100.10 ssh-ed25519 AAAATestKey",
  };

  // Without what a host's pipeline can't deploy, such as several servers on GitLab.
  const cases = everywhere.flatMap(([name, plan]) =>
    hosts.flatMap((host) => {
      try {
        return [[name, host, onHost(plan, host)] as const];
      } catch {
        return [];
      }
    }),
  );

  it("has each plan on GitHub, and elsewhere all but encrypted data and, on three, several servers", () => {
    const encrypted = cases.filter(([name]) => name === "encrypted data");
    expect(encrypted.map(([, host]) => host)).toEqual(["github-actions"]);
    expect(cases).toHaveLength(everywhere.length * hosts.length - 3 - (hosts.length - 1));
  });

  it.each(cases)("finds none in what OpsCrew renders: %s on %s", (_name, _host, moved) => {
    const originTls = { hostnames: ["shop.example.com"] };
    const text = textOf(moved, { pinnedTarget, originTls });
    expect(deployShortfalls(moved, text, { originTls: true, additions: false })).toEqual([]);
    // And something in a pipeline that does nothing.
    expect(deployShortfalls(moved, "", { originTls: true, additions: false })).not.toEqual([]);
  });

  describe("with the deploy secrets on the app's own server (122)", () => {
    const withRunner = CICD_PROVIDERS.filter((host) => CICD_HOSTS[host].serverRunner);
    const environments = [undefined, "staging"];
    const originTls = { hostnames: ["shop.example.com"] };
    const now = { originTls: true, additions: false };
    const there = (host: CicdProvider, name: string | undefined, secrets?: "server") => {
      const plan = onHost(serverPlan(), host);
      return edited(plan, {
        app: { ...plan.app, name: name === undefined ? plan.app.name : `${plan.app.name}-${name}` },
        security: { ...plan.security, basicAuth: { username: "team" } },
        environment: {
          ...(name === undefined ? {} : { name }),
          deploySource: { from: "main" },
          runner: "server",
          ...(secrets === undefined ? {} : { secrets }),
        },
      });
    };

    it("has the four Git hosts with a runner on a server", () => {
      expect(withRunner).toHaveLength(4);
    });

    it.each(withRunner.flatMap((host) => environments.map((name) => [host, name] as const)))(
      "finds none in a new pipeline, and that an old one never reads them: %s, %s",
      (host, name) => {
        const [plan, before] = [there(host, name, "server"), there(host, name)];
        expect(deployShortfalls(plan, textOf(plan, { originTls }), now)).toEqual([]);
        expect(deployShortfalls(before, textOf(before, { originTls }), now)).toEqual([]);
        expect(deployShortfalls(plan, `${textOf(before, { originTls })}\n# mine\n`, now)).toContain(
          "doesn't read the deploy secrets on the app's own server (environment.secrets: server)",
        );
      },
    );
  });

  it("finds none with copies of the app on other servers and what scales them", () => {
    for (const plan of [
      scalingPlan(),
      scalingPlan({ scaled: true }),
      scalingPlan({ canary: true }),
    ]) {
      expect(deployShortfalls(plan, textOf(plan), NOW)).toEqual([]);
    }
  });

  it("asks nothing of a deploy that only builds, or runs on this computer", () => {
    expect(deployShortfalls(localhostPlan(), "", NOW)).toEqual([]);
  });

  it("knows a pipeline's own file on every Git host", () => {
    for (const host of Object.values(CICD_HOSTS)) {
      expect(isPipelineFile(host.workflowPath([]))).toBe(true);
    }
  });

  // The files OpsCrew 0.2.14 wrote for this plan, which a repository of the issue kept.
  const kept = withProcesses(testPlan({ domain: "example.com" }), { workers: WORKERS });
  const release = (name: string) =>
    readFileSync(new URL(`./__fixtures__/release-0.2.14/${name}`, import.meta.url), "utf8");
  const texts: [string, string][] = [
    [
      "0.2.14's",
      [
        release("opscrew-deploy.yml"),
        release("deploy-upload-runtime-files-and-environment.sh"),
        release("deploy-start.sh"),
      ].join("\n"),
    ],
    ["today's", textOf(kept)],
  ];

  describe.each(texts)("with %s files of an earlier plan", (_, text) => {
    const short = (plan: DeployPlan) => deployShortfalls(plan, `${text}\n# mine\n`, NOW);

    it("finds none while the plan is the same, in whatever order", () => {
      expect(short(kept)).toEqual([]);
      expect(short(withProcesses(kept, { workers: [...WORKERS].reverse() }))).toEqual([]);
    });

    it("names a worker it doesn't start", () => {
      const more = [...WORKERS, { name: "thumbs", command: "node thumbs.js" }];
      expect(short(withProcesses(kept, { workers: more }))).toEqual(["doesn't start thumbs"]);
    });

    it("names a worker it still starts, the last ones too", () => {
      expect(short(withProcesses(kept, { workers: WORKERS.slice(0, 1) }))).toEqual([
        "still starts reports, no longer in the plan",
      ]);
      expect(short(withProcesses(kept, {}))).toEqual([
        "still starts mailer and reports, no longer in the plan",
      ]);
    });

    it("names the first scheduled job's container and file", () => {
      expect(short(withProcesses(kept, { workers: WORKERS, cron: [NIGHTLY] }))).toEqual([
        "doesn't start cron",
        "doesn't copy opscrew/runtime/crontab to the server",
      ]);
    });

    it("names a service the plan gained or no longer has", () => {
      const more = edited(kept, { services: testServices({ postgres: true, redis: true }) });
      expect(short(more)).toContain("doesn't start cache");
      expect(short(edited(kept, { services: [] }))).toContain(
        "still starts db, no longer in the plan",
      );
    });
  });

  it("names a server the deploy doesn't reach, and one it still deploys to", () => {
    const [split, alone] = [splitPlan(), serverPlan()];
    expect(deployShortfalls(split, textOf(alone), NOW)).toContain(
      "doesn't deploy to the server data",
    );
    const gone = deployShortfalls(alone, textOf(split), NOW).join("; ");
    expect(gone).toContain("still copies");
    expect(gone).toContain("opscrew/runtime/servers/data/compose.yaml");
    expect(gone).toContain("which the plan no longer has");
  });

  it("names the additions of the site it doesn't copy", () => {
    const plan = serverPlan();
    expect(deployShortfalls(plan, textOf(plan), { originTls: false, additions: true })).toEqual([
      `doesn't copy ${additionsPath(plan)} to the server`,
    ]);
  });
});
