// The guard on TEMPLATE_REVISIONS (feature 061, plan design 2): every template renders a fixed set
// of fixtures, and each output's contentDigest is recorded with its template's revision in
// `__snapshots__/revisions.txt`. An output that changes while its revision stays fails here; a pin
// refresh changes no digest. After bumping a revision, record the table again with `vitest -u`.
import { existsSync, readFileSync } from "node:fs";
import { type DeployPlan, DeployPlanSchema, type ProjectFacts } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { withAccess } from "../__fixtures__/access";
import {
  homePlan,
  noWebCommandPlan,
  testCloudflare,
  testContext,
  testPlan,
} from "../__fixtures__/plans";
import { garageStoragePlan, withLogins } from "../catalog/__fixtures__/plans";
import { renderCheck } from "../check";
import { renderDependabot } from "../dependabot";
import { ACTIONS } from "../pins";
import { portainerTestPlan } from "../portainer-target/__fixtures__/plans";
import { previewPlan } from "../previews/__fixtures__/plans";
import { renderLinuxGsmPortsHelper } from "../runtime/linuxgsm-ports";
import { cloudflarePlan, pagesPlan, ssrPlan } from "../serverless/__fixtures__/plans";
import type { RenderedFile } from "../types";
import { renderWorkflowFiles } from "../workflow";
import { localhostPlan, serverPlan, splitPlan } from "../workflow/__fixtures__/plans";
import { PIPELINES } from "../workflow/git-hosts";
import { renderOutsideCheckWorkflow } from "../workflow/outside-check";
import { renderPreviewWorkflow } from "../workflow/preview";
import { isPipelineFile, pipelineScripts, pipelineSets } from "../workflow/set";
import { contentDigest, TEMPLATE_REVISIONS, type TemplateId } from "./index";

const TABLE = "./__snapshots__/revisions.txt";

/** `plan` with weekly snapshots and a weekly restore drill (long enough to move deploy steps). */
const withDrills = (plan: DeployPlan): DeployPlan =>
  DeployPlanSchema.parse({
    ...plan,
    snapshots: { ...plan.snapshots, schedule: {}, drills: { schedule: "weekly" } },
  });

/**
 * The app's bucket in Garage on its storage server (076), the user's own server with a mount point,
 * in each release snapshot: the deploy, the rollback and the running record check its volume.
 */
function storagePlan(): DeployPlan {
  const plan = garageStoragePlan({ dir: "/mnt/files", mount: true });
  return withDrills(
    DeployPlanSchema.parse({ ...plan, deploy: { ...plan.deploy, snapshotStop: ["bucket"] } }),
  );
}

/**
 * A database with the app's own logins (047) and an extension: the deploy's setup, and the loads of the
 * rollback, the snapshots and the drill, are other scripts than with one login.
 */
function separateLoginsPlan(): DeployPlan {
  const plan = withLogins(serverPlan());
  return DeployPlanSchema.parse({
    ...plan,
    services: plan.services.map((service) =>
      service.kind === "postgres"
        ? { ...service, options: { ...service.options, extensions: ["vector"] } }
        : service,
    ),
  });
}

/** `plan` on another CI provider, with that provider's default workflow path. */
const onCi = (plan: DeployPlan, cicd: Record<string, unknown>): DeployPlan =>
  DeployPlanSchema.parse({ ...plan, cicd: { ...plan.cicd, workflowPath: undefined, ...cicd } });

/** A plain PHP app on a hosting account, behind a panel or reached over SFTP only. */
function hostingPlan(panel: "cpanel" | "sftp"): DeployPlan {
  const base = serverPlan();
  return DeployPlanSchema.parse({
    ...base,
    target: {
      provider: "hosting",
      panel,
      app: "php",
      webRoot: "public",
      php: { version: "8.3", via: panel === "sftp" ? "account" : "handler" },
    },
    services: [],
    externalServices: [],
    dns: { ...base.dns, proxied: false },
    security: { ...base.security, httpAllowedFrom: "any" },
  });
}

/** A web app with a release step and a worker in the user's cluster. */
function clusterPlan(clusterKind: "eks" | "gke" | "aks" | "k3s"): DeployPlan {
  const base = serverPlan();
  const { snapshots: _snapshots, ...deploy } = base.deploy;
  return DeployPlanSchema.parse({
    ...base,
    deploy,
    snapshots: undefined,
    target: { provider: "kubernetes", mode: "kubernetes", namespace: "shop", clusterKind },
    app: { ...base.app, releaseCommand: "npm run migrate" },
    processes: {
      workers: [{ name: "mail", command: "node dist/mail.js", source: "user" }],
      cron: [],
    },
    services: [],
    externalServices: ["postgres"],
  });
}

/** Each pipeline that asks the app from outside, for an app whose front page is behind Access. */
const BEHIND_ACCESS: readonly [string, DeployPlan, TemplateId][] = [
  ["cloud-server", serverPlan(), "gha-deploy"],
  ["preview", previewPlan({ secrets: "environment" }), "gha-preview"],
  [
    "portainer-swarm",
    (() => {
      const plan = portainerTestPlan();
      return DeployPlanSchema.parse({ ...plan, target: { ...plan.target, swarm: true } });
    })(),
    "gha-portainer",
  ],
  ["cloudflare-workers", cloudflarePlan(), "gha-cloudflare-workers"],
  [
    "gitlab",
    onCi(serverPlan(), { provider: "gitlab-ci", registry: "gitlab-registry" }),
    "gitlab-deploy",
  ],
  [
    "forgejo",
    onCi(serverPlan(), { provider: "forgejo-actions", registry: "forgejo-registry" }),
    "forgejo-gitea-deploy",
  ],
  [
    "azure-pipelines",
    onCi(serverPlan(), {
      provider: "azure-pipelines",
      registry: "acr",
      registryHost: "acmeshop.azurecr.io",
    }),
    "azure-pipelines-deploy",
  ],
  [
    "bitbucket",
    onCi(serverPlan(), { provider: "bitbucket-pipelines", registry: "bitbucket-packages" }),
    "bitbucket-deploy",
  ],
];

/** `plan` with its variables in an encrypted file of the repository, opened on the server's runner. */
const withEncryptedEnv = (plan: DeployPlan): DeployPlan =>
  DeployPlanSchema.parse({
    ...plan,
    environment: { ...plan.environment, runner: "server", encryptedEnvFile: ".env.production" },
  });

/** `plan` for an app Railpack builds, with a secret its build reads: the build's other steps. */
const withRailpackSecret = (plan: DeployPlan): DeployPlan =>
  DeployPlanSchema.parse({
    ...plan,
    app: {
      ...plan.app,
      build: {
        builder: "railpack",
        chosen: "auto",
        reason: "The test chose it.",
        runtime: { language: "node", version: "24" },
        probe: "bash",
      },
      env: [
        ...plan.app.env,
        { name: "NPM_TOKEN", secret: true, source: "user", buildSecret: true },
      ],
    },
  });

/** The app on a Docker Swarm in the user's own server. */
const ownSwarmPlan = (): DeployPlan =>
  DeployPlanSchema.parse({
    ...testPlan({ provider: "own" }),
    target: { provider: "own", mode: "vps-compose", arch: "amd64", access: "public", swarm: true },
  });

/** Each pipeline that builds the image with Railpack, for {@link withRailpackSecret}. */
const RAILPACK: readonly [string, () => DeployPlan, TemplateId][] = [
  ["cloud-server", serverPlan, "gha-deploy"],
  ["preview", () => previewPlan({ secrets: "environment" }), "gha-preview"],
  ["portainer", portainerTestPlan, "gha-portainer"],
  ["own-swarm", ownSwarmPlan, "gha-own-swarm"],
  ["kubernetes", () => clusterPlan("k3s"), "gha-kubernetes"],
  [
    "forgejo",
    () => onCi(serverPlan(), { provider: "forgejo-actions", registry: "forgejo-registry" }),
    "forgejo-gitea-deploy",
  ],
];

const ctx = () => testContext({ cloudflare: testCloudflare() });
const withCheck = (plan: DeployPlan): DeployPlan =>
  DeployPlanSchema.parse({ ...plan, observability: { check: { enabled: true } } });

/** Each fixture's rendered files, and the template each of its pipeline files must name. */
const FIXTURES: readonly {
  name: string;
  files: () => RenderedFile[];
  /** The template of each file, by path pattern; a file matching none must name none. */
  templates: readonly [RegExp, TemplateId][];
}[] = [
  ...(
    [
      ["cloud-server", withDrills(serverPlan())],
      [
        "cloud-server-encrypted",
        withDrills(
          DeployPlanSchema.parse({
            ...serverPlan(),
            dataEncryption: { backing: "file", sizeGb: 20 },
          }),
        ),
      ],
      ["no-web-command", noWebCommandPlan("python -m bot.health")],
      ["several-servers", withDrills(splitPlan())],
      ["home-runner-machine", withDrills(homePlan({ runner: "host" }))],
      ["storage-server", storagePlan()],
      ["separate-logins", withDrills(separateLoginsPlan())],
    ] as const
  ).map(([name, plan]) => ({
    name,
    files: () => renderWorkflowFiles(plan, ctx()),
    templates: [
      [/^\.github\/workflows\//, "gha-deploy"],
      [/\/deploy-steps\//, "deploy-steps"],
    ] as [RegExp, TemplateId][],
  })),
  {
    name: "localhost",
    files: () =>
      renderWorkflowFiles(localhostPlan(), {
        ...testContext(),
        localhost: { hostname: "shop.localhost" },
      }),
    templates: [
      [/^\.github\/workflows\//, "gha-deploy"],
      [/\/deploy-steps\//, "deploy-steps"],
    ],
  },
  {
    name: "preview",
    files: () => [renderPreviewWorkflow(previewPlan({ secrets: "environment" }), testContext())],
    templates: [[/./, "gha-preview"]],
  },
  {
    name: "check",
    files: () =>
      renderCheck({
        plans: [withCheck(testPlan({ domain: "example.com", www: true }))],
        repo: { owner: "example-org", name: "example-app", public: true },
      }),
    templates: [
      [/\.yml$/, "gha-check"],
      [/\.mjs$/, "check-script"],
    ],
  },
  {
    name: "outside-check",
    files: () => [renderOutsideCheckWorkflow()],
    templates: [[/./, "gha-outside-check"]],
  },
  ...(["updater", "cloudflare"] as const).map((redeploy) => ({
    name: `portainer-${redeploy}`,
    files: () =>
      renderWorkflowFiles(
        portainerTestPlan({
          redeploy,
          web: { mode: redeploy === "updater" ? "tunnel" : "caddy" },
        }),
        testContext(),
      ),
    templates: [[/./, "gha-portainer"]] as [RegExp, TemplateId][],
  })),
  {
    name: "own-swarm",
    files: () => renderWorkflowFiles(ownSwarmPlan(), testContext()),
    templates: [[/./, "gha-own-swarm"]],
  },
  {
    name: "cloudflare-workers-static",
    files: () => renderWorkflowFiles(cloudflarePlan(), ctx()),
    templates: [[/./, "gha-cloudflare-workers"]],
  },
  {
    name: "cloudflare-workers-ssr",
    files: () => renderWorkflowFiles(ssrPlan(), ctx()),
    templates: [[/./, "gha-cloudflare-workers"]],
  },
  {
    name: "github-pages",
    files: () => renderWorkflowFiles(pagesPlan(), testContext()),
    templates: [[/./, "gha-pages"]],
  },
  {
    name: "hosting-panel",
    files: () => renderWorkflowFiles(hostingPlan("cpanel"), ctx()),
    templates: [[/./, "gha-hosting"]],
  },
  {
    name: "hosting-sftp",
    files: () => renderWorkflowFiles(hostingPlan("sftp"), ctx()),
    templates: [[/./, "gha-sftp"]],
  },
  ...(["k3s", "eks", "gke", "aks"] as const).flatMap((kind) => [
    {
      name: `kubernetes-${kind}`,
      files: () => renderWorkflowFiles(clusterPlan(kind), testContext()),
      templates: [[/./, "gha-kubernetes"]] as [RegExp, TemplateId][],
    },
    {
      name: `gitlab-kubernetes-${kind}`,
      files: () =>
        renderWorkflowFiles(
          onCi(clusterPlan(kind), { provider: "gitlab-ci", registry: "gitlab-registry" }),
          testContext(),
        ),
      templates: [[/./, "gitlab-kubernetes"]] as [RegExp, TemplateId][],
    },
  ]),
  {
    name: "gitlab",
    files: () =>
      renderWorkflowFiles(
        onCi(serverPlan(), { provider: "gitlab-ci", registry: "gitlab-registry" }),
        testContext(),
      ),
    templates: [[/./, "gitlab-deploy"]],
  },
  {
    name: "gitlab-root",
    files: () => {
      const root = PIPELINES["gitlab-ci"].rootFile?.();
      return root === undefined ? [] : [root];
    },
    templates: [[/./, "gitlab-root"]],
  },
  ...(
    [
      ["forgejo", "forgejo-actions", "forgejo-registry"],
      ["gitea", "gitea-actions", "gitea-registry"],
    ] as const
  ).map(([name, provider, registry]) => ({
    name,
    files: () => renderWorkflowFiles(onCi(serverPlan(), { provider, registry }), testContext()),
    templates: [[/./, "forgejo-gitea-deploy"]] as [RegExp, TemplateId][],
  })),
  ...(
    [
      ["github", "github-actions", "ghcr", "gha-deploy"],
      ["gitlab", "gitlab-ci", "gitlab-registry", "gitlab-deploy"],
      ["forgejo", "forgejo-actions", "forgejo-registry", "forgejo-gitea-deploy"],
      ["gitea", "gitea-actions", "gitea-registry", "forgejo-gitea-deploy"],
    ] as const
  ).map(([name, provider, registry, template]) => ({
    name: `${name}-encrypted-env`,
    files: () =>
      renderWorkflowFiles(
        withEncryptedEnv(onCi(serverPlan(), { provider, registry })),
        testContext(),
      ),
    templates: [
      [/\/read-encrypted\.mjs$/, "encrypted-reader"],
      [/\/deploy-steps\//, "deploy-steps"],
      [/./, template],
    ] as [RegExp, TemplateId][],
  })),
  {
    name: "azure-pipelines",
    files: () =>
      renderWorkflowFiles(
        onCi(serverPlan(), {
          provider: "azure-pipelines",
          registry: "acr",
          registryHost: "acmeshop.azurecr.io",
        }),
        testContext({ github: { owner: "acme/Shop", repo: "Web" } }),
      ),
    templates: [[/./, "azure-pipelines-deploy"]],
  },
  {
    name: "bitbucket",
    files: () =>
      renderWorkflowFiles(
        onCi(serverPlan(), {
          provider: "bitbucket-pipelines",
          registry: "bitbucket-packages",
        }),
        testContext(),
      ),
    templates: [[/./, "bitbucket-deploy"]],
  },
  ...(
    [
      ["gitlab", "gitlab-deploy", { provider: "gitlab-ci", registry: "gitlab-registry" }],
      [
        "forgejo",
        "forgejo-gitea-deploy",
        { provider: "forgejo-actions", registry: "forgejo-registry" },
      ],
      [
        "azure-pipelines",
        "azure-pipelines-deploy",
        { provider: "azure-pipelines", registry: "acr", registryHost: "acmeshop.azurecr.io" },
      ],
      [
        "bitbucket",
        "bitbucket-deploy",
        { provider: "bitbucket-pipelines", registry: "bitbucket-packages" },
      ],
    ] as const
  ).map(([name, template, cicd]) => ({
    name: `${name}-separate-logins`,
    files: () =>
      renderWorkflowFiles(
        onCi(separateLoginsPlan(), cicd),
        testContext(
          name === "azure-pipelines" ? { github: { owner: "acme/Shop", repo: "Web" } } : {},
        ),
      ),
    templates: [[/./, template]] as [RegExp, TemplateId][],
  })),
  ...RAILPACK.map(([name, plan, id]) => ({
    name: `${name}-railpack-secret`,
    files: () => {
      const built = withRailpackSecret(plan());
      return id === "gha-preview"
        ? [renderPreviewWorkflow(built, testContext())]
        : renderWorkflowFiles(built, testContext());
    },
    templates: [
      [/\/deploy-steps\//, "deploy-steps"],
      [/./, id],
    ] as [RegExp, TemplateId][],
  })),
  ...BEHIND_ACCESS.map(([name, plan, id]) => ({
    name: `${name}-access`,
    files: () => {
      const access = withAccess(plan, { healthPath: "/" });
      return id === "gha-preview"
        ? [renderPreviewWorkflow(access, testContext())]
        : renderWorkflowFiles(access, ctx());
    },
    templates: [
      [/\/deploy-steps\//, "deploy-steps"],
      [/./, id],
    ] as [RegExp, TemplateId][],
  })),
  {
    name: "linuxgsm-ports",
    files: () => [
      {
        path: "opscrew-linuxgsm-ports.cjs",
        content: renderLinuxGsmPortsHelper().script,
        kind: "runtime",
        template: { id: "linuxgsm-ports", revision: TEMPLATE_REVISIONS["linuxgsm-ports"] },
      },
    ],
    templates: [[/./, "linuxgsm-ports"]],
  },
];

/** One recorded line: which fixture and file, its template's revision, and its digest. */
interface Entry {
  key: string;
  id: string;
  revision: number;
  digest: string;
}

/** Every fixture's pipeline files as table entries. */
function entries(): Entry[] {
  return FIXTURES.flatMap(({ name, files }) =>
    files().flatMap((file) =>
      file.template === undefined
        ? []
        : [
            {
              key: `${name}:${file.path}`,
              id: file.template.id,
              revision: file.template.revision,
              digest: contentDigest(file.content),
            },
          ],
    ),
  );
}

const formatTable = (table: readonly Entry[]) =>
  table.map((e) => `${e.key} ${e.id}@${e.revision} ${e.digest}\n`).join("");

function parseTable(text: string): Entry[] {
  return text
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => {
      const [key = "", template = "", digest = ""] = line.split(" ");
      const [id = "", revision = ""] = template.split("@");
      return { key, id, revision: Number(revision), digest };
    });
}

/** What changed in `current` against `recorded` while its template's revision stayed. */
function unbumped(recorded: readonly Entry[], current: readonly Entry[]): string[] {
  const before = new Map(recorded.map((e) => [e.key, e]));
  return current.flatMap((e) => {
    const old = before.get(e.key);
    return old !== undefined && old.revision === e.revision && old.digest !== e.digest
      ? [`${e.key} changed: bump TEMPLATE_REVISIONS.${e.id}`]
      : [];
  });
}

describe("the renderers' templates", () => {
  it.each(FIXTURES.map((f) => [f.name, f] as const))(
    "names its template on each pipeline file, at its revision (%s)",
    (_, { files, templates }) => {
      const rendered = files();
      expect(rendered.length).toBeGreaterThan(0);
      for (const file of rendered) {
        const id = templates.find(([pattern]) => pattern.test(file.path))?.[1];
        expect(file.template, file.path).toEqual(
          id === undefined ? undefined : { id, revision: TEMPLATE_REVISIONS[id] },
        );
      }
    },
  );

  it("moves deploy steps into files in at least one fixture", () => {
    const ids = entries().map((e) => e.id);
    expect(ids).toContain("deploy-steps");
    expect(new Set(ids)).toEqual(new Set(Object.keys(TEMPLATE_REVISIONS)));
  });

  it("leaves the check's configuration and the Dependabot config without one", () => {
    const check = FIXTURES.find((f) => f.name === "check")?.files() ?? [];
    expect(check.find((f) => f.path.endsWith("check.json"))?.template).toBeUndefined();
    const facts: ProjectFacts = {
      name: "shop",
      languages: ["javascript"],
      packageManager: "npm",
      frameworks: [],
      appKind: "api",
      platformExport: { platform: "none", evidence: [] },
      build: {},
      runtimeVersions: {},
      envVars: [],
      services: [],
      docker: {},
      monorepo: false,
      appDir: ".",
      git: {},
    };
    expect(renderDependabot(facts, serverPlan()).template).toBeUndefined();
  });
});

describe("the scripts of the repository a pipeline runs", () => {
  it.each(FIXTURES.map((f) => [f.name, f] as const))(
    "are rendered with it, and each rendered script is run by one (%s)",
    (_, { files }) => {
      const rendered = files();
      const pipelines = rendered.filter(
        (file) => file.template !== undefined && isPipelineFile(file.path),
      );
      if (pipelines.length === 0) return;
      const paths = rendered.map((file) => file.path);
      const run = pipelines.flatMap((file) => pipelineScripts(file.content));
      expect(paths).toEqual(expect.arrayContaining(run));
      const scripts = rendered.filter((file) => /\.(?:sh|m?js)$/.test(file.path));
      expect(run).toEqual(expect.arrayContaining(scripts.map((file) => file.path)));
      const inSets = pipelineSets(rendered).flatMap((set) => set.files);
      expect(inSets).toEqual(expect.arrayContaining(rendered.filter((file) => file.template)));
    },
  );
});

describe("the revision guard", () => {
  const entry = (digest: string, revision = 1): Entry => ({
    key: "cloud-server:.github/workflows/opscrew-deploy.yml",
    id: "gha-deploy",
    revision,
    digest,
  });
  const a = `sha256:${"a".repeat(64)}`;
  const b = `sha256:${"b".repeat(64)}`;

  it("asks for a bump when an output changes and its revision stays", () => {
    expect(unbumped([entry(a)], [entry(b)])).toEqual([
      "cloud-server:.github/workflows/opscrew-deploy.yml changed: bump TEMPLATE_REVISIONS.gha-deploy",
    ]);
  });

  it("passes a bumped revision, an unchanged output and a new fixture", () => {
    expect(unbumped([entry(a)], [entry(b, 2)])).toEqual([]);
    expect(unbumped([entry(a)], [entry(a)])).toEqual([]);
    expect(unbumped([], [entry(a)])).toEqual([]);
  });

  it("passes a pin refresh", () => {
    const [workflow] = renderWorkflowFiles(serverPlan(), ctx());
    const bumped = workflow.content.replaceAll(
      ACTIONS.checkout,
      `actions/checkout@${"f".repeat(40)} # v9.9.9`,
    );
    expect(bumped).not.toBe(workflow.content);
    expect(
      unbumped([entry(contentDigest(workflow.content))], [entry(contentDigest(bumped))]),
    ).toEqual([]);
  });

  it("reads back the table it writes", () => {
    const table = [entry(a), { ...entry(b, 3), key: "check:opscrew/check/check.mjs" }];
    expect(parseTable(formatTable(table))).toEqual(table);
  });

  it("finds every template's output where it was recorded, or its revision bumped", async () => {
    const current = entries();
    const recorded = existsSync(new URL(TABLE, import.meta.url))
      ? parseTable(readFileSync(new URL(TABLE, import.meta.url), "utf8"))
      : [];
    const stale = unbumped(recorded, current);
    expect(stale, stale.join("\n")).toEqual([]);
    await expect(formatTable(current)).toMatchFileSnapshot(TABLE);
  });
});
