import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { realpathSync, renameSync } from "node:fs";
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rename,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  clearProjectHomeCache,
  currentProjectFile,
  ensureStateDir,
  exists,
  FIRST_COMMIT_MARKER,
  FOLDER_NAMES_FILE,
  legacyProjectIdFor,
  normaliseGitRemoteUrl,
  PROJECT_ID_MARKER,
  type ProjectPaths,
  prepareProjectHome,
  projectIdFor,
  readTextIfExists,
  recordedProjectFile,
  resolveProjectPaths,
  stripBom,
  tfstateFile,
  toPosixRelative,
} from "./paths";

const isWindows = process.platform === "win32";

let tmp: string;

beforeEach(async () => {
  clearProjectHomeCache();
  // Git names a worktree by its real path; the temporary folder's can be a short one (Windows'
  // RUNNER~1) or behind a link (macOS' /var).
  tmp = realpathSync.native(await mkdtemp(path.join(tmpdir(), "opscrew-paths-")));
});

afterEach(async () => {
  await rm(tmp, { recursive: true, force: true });
});

function sha12(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex").slice(0, 12);
}

describe("resolveProjectPaths", () => {
  it("resolves every directory and file under the project root and the home directory", () => {
    const root = path.join(tmp, "My App");
    const home = path.join(tmp, "home");
    const p = resolveProjectPaths(root, { env: {}, homedir: home });

    expect(p.root).toBe(root);
    expect(p.projectId).toBe(projectIdFor(root));
    expect(p.artefactsDir).toBe(path.join(root, "opscrew"));
    expect(p.stateDir).toBe(path.join(root, ".opscrew"));
    expect(p.homeDir).toBe(path.join(home, ".opscrew"));
    expect(p.projectHomeDir).toBe(path.join(home, ".opscrew", "projects", p.projectId));
    expect(p.auditDir).toBe(path.join(home, ".opscrew", "audit"));

    expect(p.files).toEqual({
      architecture: path.join(root, "opscrew", "architecture.json"),
      architectureMd: path.join(root, "opscrew", "ARCHITECTURE.md"),
      declared: path.join(root, "opscrew", "declared.yaml"),
      requirements: path.join(root, "opscrew", "requirements.yaml"),
      plan: path.join(root, "opscrew", "plan.yaml"),
      scanReportMd: path.join(root, "opscrew", "SECURITY_SCAN.md"),
      scanReportJson: path.join(root, ".opscrew", "scan.json"),
      securityReport: path.join(root, "opscrew", "SECURITY_REPORT.md"),
      runbook: path.join(root, "opscrew", "RUNBOOK.md"),
      state: path.join(root, ".opscrew", "state.json"),
      approvals: path.join(root, ".opscrew", "approvals.jsonl"),
      costs: path.join(root, ".opscrew", "costs.jsonl"),
      plansDir: path.join(root, ".opscrew", "plans"),
      tfstateDir: path.join(root, ".opscrew", "tfstate"),
      cloudflareRecord: path.join(root, ".opscrew", "cloudflare.json"),
      deployKey: path.join(p.projectHomeDir, "deploy_key"),
      deployKeyPub: path.join(p.projectHomeDir, "deploy_key.pub"),
      knownHosts: path.join(p.projectHomeDir, "known_hosts"),
      statePassphrase: path.join(p.projectHomeDir, "state_passphrase"),
      deploySecrets: path.join(p.projectHomeDir, "deploy_secrets.json"),
      checkKey: path.join(p.projectHomeDir, "check_key"),
      beszelSecrets: path.join(p.projectHomeDir, "beszel_secrets.json"),
      giteaSecrets: path.join(p.projectHomeDir, "gitea_secrets.json"),
      grafanaCloudToken: path.join(p.projectHomeDir, "grafana_cloud_token"),
      previewKey: path.join(p.projectHomeDir, "preview_key"),
      previewKeyPub: path.join(p.projectHomeDir, "preview_key.pub"),
      shared: {
        architecture: path.join(root, "opscrew", "architecture.json"),
        architectureMd: path.join(root, "opscrew", "ARCHITECTURE.md"),
        scanReportMd: path.join(root, "opscrew", "SECURITY_SCAN.md"),
        scanReportJson: path.join(root, ".opscrew", "scan.json"),
        proxyDir: path.join(root, "opscrew", "proxy"),
        requirementsBase: path.join(root, "opscrew", "requirements.yaml"),
      },
    });
  });

  it("returns only absolute paths, even for a relative root", () => {
    const p = resolveProjectPaths(".", { env: {}, homedir: tmp });
    expect(p.root).toBe(path.resolve("."));
    const { shared, ...own } = p.files;
    const all = [
      p.root,
      p.artefactsDir,
      p.stateDir,
      p.homeDir,
      p.projectHomeDir,
      p.auditDir,
      ...Object.values(own),
      ...Object.values(shared),
    ];
    for (const value of all) expect(path.isAbsolute(value), value).toBe(true);
  });

  it("uses OPSCREW_HOME as the user-level directory when set", () => {
    const override = path.join(tmp, "custom-home");
    const p = resolveProjectPaths(path.join(tmp, "app"), {
      env: { OPSCREW_HOME: override },
      homedir: path.join(tmp, "ignored"),
    });
    expect(p.homeDir).toBe(override);
    expect(p.auditDir).toBe(path.join(override, "audit"));
    expect(p.projectHomeDir).toBe(path.join(override, "projects", p.projectId));
  });

  it("ignores an empty OPSCREW_HOME", () => {
    const p = resolveProjectPaths(path.join(tmp, "app"), {
      env: { OPSCREW_HOME: "" },
      homedir: tmp,
    });
    expect(p.homeDir).toBe(path.join(tmp, ".opscrew"));
  });

  it("resolves prod, with or without its name, to today's paths", () => {
    const root = path.join(tmp, "app");
    const today = resolveProjectPaths(root, { env: {}, homedir: tmp });
    expect(today.environment).toBe("prod");
    expect(resolveProjectPaths(root, { env: {}, homedir: tmp, environment: "prod" })).toEqual(
      today,
    );
  });

  it("gives another environment its own artefacts, state and project-home folders", () => {
    const root = path.join(tmp, "app");
    const prod = resolveProjectPaths(root, { env: {}, homedir: tmp });
    const p = resolveProjectPaths(root, { env: {}, homedir: tmp, environment: "staging" });
    const own = (dir: string) => path.join(dir, "environments", "staging");

    expect(p.environment).toBe("staging");
    expect(p.root).toBe(prod.root);
    expect(p.projectId).toBe(prod.projectId);
    expect(p.homeDir).toBe(prod.homeDir);
    expect(p.auditDir).toBe(prod.auditDir);
    expect(p.artefactsDir).toBe(own(prod.artefactsDir));
    expect(p.stateDir).toBe(own(prod.stateDir));
    expect(p.projectHomeDir).toBe(own(prod.projectHomeDir));

    const artefacts = own(path.join(root, "opscrew"));
    const state = own(path.join(root, ".opscrew"));
    const home = own(prod.projectHomeDir);
    expect(p.files).toEqual({
      architecture: path.join(root, "opscrew", "architecture.json"),
      architectureMd: path.join(root, "opscrew", "ARCHITECTURE.md"),
      declared: path.join(root, "opscrew", "declared.yaml"),
      requirements: path.join(artefacts, "requirements.yaml"),
      plan: path.join(artefacts, "plan.yaml"),
      scanReportMd: path.join(root, "opscrew", "SECURITY_SCAN.md"),
      scanReportJson: path.join(root, ".opscrew", "scan.json"),
      securityReport: path.join(artefacts, "SECURITY_REPORT.md"),
      runbook: path.join(artefacts, "RUNBOOK.md"),
      state: path.join(state, "state.json"),
      approvals: path.join(state, "approvals.jsonl"),
      costs: path.join(state, "costs.jsonl"),
      plansDir: path.join(state, "plans"),
      tfstateDir: path.join(state, "tfstate"),
      cloudflareRecord: path.join(state, "cloudflare.json"),
      deployKey: path.join(home, "deploy_key"),
      deployKeyPub: path.join(home, "deploy_key.pub"),
      knownHosts: path.join(home, "known_hosts"),
      statePassphrase: path.join(home, "state_passphrase"),
      deploySecrets: path.join(home, "deploy_secrets.json"),
      checkKey: path.join(home, "check_key"),
      beszelSecrets: path.join(home, "beszel_secrets.json"),
      giteaSecrets: path.join(home, "gitea_secrets.json"),
      grafanaCloudToken: path.join(home, "grafana_cloud_token"),
      previewKey: path.join(home, "preview_key"),
      previewKeyPub: path.join(home, "preview_key.pub"),
      shared: prod.files.shared,
    });
  });

  it("keeps two environments apart and shares prod's common files with both", () => {
    const root = path.join(tmp, "app");
    const prod = resolveProjectPaths(root, { env: {}, homedir: tmp });
    const staging = resolveProjectPaths(root, { env: {}, homedir: tmp, environment: "staging" });
    const preview = resolveProjectPaths(root, { env: {}, homedir: tmp, environment: "preview-2" });

    const { shared: _prodShared, ...prodOwn } = prod.files;
    const { shared: _stagingShared, ...stagingOwn } = staging.files;
    const { shared: _previewShared, ...previewOwn } = preview.files;
    const sharedNames = [
      "architecture",
      "architectureMd",
      "declared",
      "scanReportMd",
      "scanReportJson",
    ];
    for (const [name, file] of Object.entries(stagingOwn)) {
      const others = [
        prodOwn[name as keyof typeof prodOwn],
        previewOwn[name as keyof typeof previewOwn],
      ];
      if (sharedNames.includes(name)) expect(others, name).toEqual([file, file]);
      else expect(others, name).not.toContain(file);
    }
    expect(staging.files.shared).toEqual(prod.files.shared);
    expect(preview.files.shared).toEqual(prod.files.shared);
  });

  it("refuses a name that is not an environment name", () => {
    const refused = ["Staging", "../prod", "staging/x", "", "a-name-longer-than-16"];
    const reserved = ["con", "prn", "aux", "nul", "com0", "com9", "lpt0", "lpt9"];
    // opscrew/infra/<env> would be a storage root (opscrew/infra/storage, …/storage-<env>).
    // …or the modules every root shares (opscrew/infra/modules).
    const storage = [
      "storage",
      "storage-x",
      "storage-",
      "backups",
      "backups-x",
      "backups-",
      "modules",
    ];
    // Prod's GitHub environment, GitHub Pages' own, and names whose OPSCREW_<ENV>_… secrets would
    // be a service's env file (OPSCREW_SERVICE_<NAME>_ENV) or a server-less site's variable
    // (OPSCREW_ENV_<NAME>).
    const secrets = [
      "production",
      "github-pages",
      "service",
      "x-service",
      "service-x",
      "a-service-b",
    ];
    const siteVariables = ["env", "x-env", "env-x", "a-env-b"];
    for (const environment of [...refused, ...reserved, ...storage, ...secrets, ...siteVariables]) {
      const resolve = () =>
        resolveProjectPaths(path.join(tmp, "app"), { env: {}, homedir: tmp, environment });
      expect(resolve, environment).toThrow(
        expect.objectContaining({
          code: "INVALID_INPUT",
          message: `"${environment}" is not an environment name: it must be 1-16 lower-case letters, digits or hyphens and start with a letter, and not a name Windows reserves (con, nul, com1…) or one OpsCrew reserves (production, github-pages, modules, storage or backups, a name starting with storage- or backups-, or a name with service or env as one of its hyphen-separated parts, such as service, db-service or env).`,
        }),
      );
    }
    for (const environment of [
      "console",
      "com10",
      "nul-1",
      "lpt",
      "storages",
      "store",
      "my-storage",
      "productions",
      "pre-production",
      "services",
      "selfservice",
      "x-services",
      "venv",
      "envoy",
      "environment",
      "dev-envs",
      "github",
      "pages",
      "my-github-pages",
      "modules-2",
      "my-modules",
    ]) {
      const p = resolveProjectPaths(path.join(tmp, "app"), { env: {}, homedir: tmp, environment });
      expect(p.environment).toBe(environment);
    }
  });

  it.runIf(isWindows)("lays out an environment under a Windows drive root", () => {
    const p = resolveProjectPaths("D:\\work\\app", {
      env: {},
      homedir: "C:\\Users\\me",
      environment: "staging",
    });
    expect(p.artefactsDir).toBe("D:\\work\\app\\opscrew\\environments\\staging");
    expect(p.stateDir).toBe("D:\\work\\app\\.opscrew\\environments\\staging");
    expect(p.projectHomeDir).toBe(
      `C:\\Users\\me\\.opscrew\\projects\\${p.projectId}\\environments\\staging`,
    );
    expect(p.files.shared.proxyDir).toBe("D:\\work\\app\\opscrew\\proxy");
    expect(tfstateFile(p)).toBe(
      "D:\\work\\app\\.opscrew\\environments\\staging\\tfstate\\staging.tfstate",
    );
  });

  it.runIf(!isWindows)("lays out an environment under a POSIX root", () => {
    const p = resolveProjectPaths("/srv/app", {
      env: {},
      homedir: "/home/me",
      environment: "staging",
    });
    expect(p.artefactsDir).toBe("/srv/app/opscrew/environments/staging");
    expect(p.stateDir).toBe("/srv/app/.opscrew/environments/staging");
    expect(p.projectHomeDir).toBe(`/home/me/.opscrew/projects/${p.projectId}/environments/staging`);
    expect(p.files.shared.proxyDir).toBe("/srv/app/opscrew/proxy");
    expect(tfstateFile(p)).toBe("/srv/app/.opscrew/environments/staging/tfstate/staging.tfstate");
  });
});

describe("resolveProjectPaths for the apps of a repository", () => {
  const FIELDS = [
    "root",
    "environment",
    "projectId",
    "artefactsDir",
    "stateDir",
    "homeDir",
    "projectHomeDir",
    "auditDir",
    "files",
  ];

  /** Every field of `p`, its paths relative to `tmp` with forward slashes, its id as `<id>`. */
  function layout(p: ProjectPaths): unknown {
    return JSON.parse(
      JSON.stringify(p, (key, value: unknown) => {
        if (key === "projectId") return "<id>";
        if (typeof value !== "string" || !path.isAbsolute(value)) return value;
        return toPosixRelative(tmp, value).replace(p.projectId, "<id>");
      }),
    );
  }

  const resolve = (options: { app?: string; environment?: string } = {}) =>
    resolveProjectPaths(path.join(tmp, "app"), {
      env: {},
      homedir: path.join(tmp, "home"),
      ...options,
    });

  it("keeps every field of the first app's prod paths as they were", () => {
    const p = resolve();
    expect(Object.keys(p)).toEqual(FIELDS);
    expect(layout(p)).toEqual({
      root: "app",
      environment: "prod",
      projectId: "<id>",
      artefactsDir: "app/opscrew",
      stateDir: "app/.opscrew",
      homeDir: "home/.opscrew",
      projectHomeDir: "home/.opscrew/projects/<id>",
      auditDir: "home/.opscrew/audit",
      files: {
        architecture: "app/opscrew/architecture.json",
        architectureMd: "app/opscrew/ARCHITECTURE.md",
        declared: "app/opscrew/declared.yaml",
        requirements: "app/opscrew/requirements.yaml",
        plan: "app/opscrew/plan.yaml",
        scanReportMd: "app/opscrew/SECURITY_SCAN.md",
        scanReportJson: "app/.opscrew/scan.json",
        securityReport: "app/opscrew/SECURITY_REPORT.md",
        runbook: "app/opscrew/RUNBOOK.md",
        state: "app/.opscrew/state.json",
        approvals: "app/.opscrew/approvals.jsonl",
        costs: "app/.opscrew/costs.jsonl",
        plansDir: "app/.opscrew/plans",
        tfstateDir: "app/.opscrew/tfstate",
        cloudflareRecord: "app/.opscrew/cloudflare.json",
        deployKey: "home/.opscrew/projects/<id>/deploy_key",
        deployKeyPub: "home/.opscrew/projects/<id>/deploy_key.pub",
        knownHosts: "home/.opscrew/projects/<id>/known_hosts",
        statePassphrase: "home/.opscrew/projects/<id>/state_passphrase",
        deploySecrets: "home/.opscrew/projects/<id>/deploy_secrets.json",
        checkKey: "home/.opscrew/projects/<id>/check_key",
        beszelSecrets: "home/.opscrew/projects/<id>/beszel_secrets.json",
        giteaSecrets: "home/.opscrew/projects/<id>/gitea_secrets.json",
        grafanaCloudToken: "home/.opscrew/projects/<id>/grafana_cloud_token",
        previewKey: "home/.opscrew/projects/<id>/preview_key",
        previewKeyPub: "home/.opscrew/projects/<id>/preview_key.pub",
        shared: {
          architecture: "app/opscrew/architecture.json",
          architectureMd: "app/opscrew/ARCHITECTURE.md",
          scanReportMd: "app/opscrew/SECURITY_SCAN.md",
          scanReportJson: "app/.opscrew/scan.json",
          proxyDir: "app/opscrew/proxy",
          requirementsBase: "app/opscrew/requirements.yaml",
        },
      },
    });
    expect(tfstateFile(p)).toBe(path.join(tmp, "app", ".opscrew", "tfstate", "prod.tfstate"));
  });

  it("keeps every field of the first app's environment paths as they were", () => {
    const p = resolve({ environment: "staging" });
    expect(Object.keys(p)).toEqual(FIELDS);
    expect(layout(p)).toEqual({
      root: "app",
      environment: "staging",
      projectId: "<id>",
      artefactsDir: "app/opscrew/environments/staging",
      stateDir: "app/.opscrew/environments/staging",
      homeDir: "home/.opscrew",
      projectHomeDir: "home/.opscrew/projects/<id>/environments/staging",
      auditDir: "home/.opscrew/audit",
      files: {
        architecture: "app/opscrew/architecture.json",
        architectureMd: "app/opscrew/ARCHITECTURE.md",
        declared: "app/opscrew/declared.yaml",
        requirements: "app/opscrew/environments/staging/requirements.yaml",
        plan: "app/opscrew/environments/staging/plan.yaml",
        scanReportMd: "app/opscrew/SECURITY_SCAN.md",
        scanReportJson: "app/.opscrew/scan.json",
        securityReport: "app/opscrew/environments/staging/SECURITY_REPORT.md",
        runbook: "app/opscrew/environments/staging/RUNBOOK.md",
        state: "app/.opscrew/environments/staging/state.json",
        approvals: "app/.opscrew/environments/staging/approvals.jsonl",
        costs: "app/.opscrew/environments/staging/costs.jsonl",
        plansDir: "app/.opscrew/environments/staging/plans",
        tfstateDir: "app/.opscrew/environments/staging/tfstate",
        cloudflareRecord: "app/.opscrew/environments/staging/cloudflare.json",
        deployKey: "home/.opscrew/projects/<id>/environments/staging/deploy_key",
        deployKeyPub: "home/.opscrew/projects/<id>/environments/staging/deploy_key.pub",
        knownHosts: "home/.opscrew/projects/<id>/environments/staging/known_hosts",
        statePassphrase: "home/.opscrew/projects/<id>/environments/staging/state_passphrase",
        deploySecrets: "home/.opscrew/projects/<id>/environments/staging/deploy_secrets.json",
        checkKey: "home/.opscrew/projects/<id>/environments/staging/check_key",
        beszelSecrets: "home/.opscrew/projects/<id>/environments/staging/beszel_secrets.json",
        giteaSecrets: "home/.opscrew/projects/<id>/environments/staging/gitea_secrets.json",
        grafanaCloudToken: "home/.opscrew/projects/<id>/environments/staging/grafana_cloud_token",
        previewKey: "home/.opscrew/projects/<id>/environments/staging/preview_key",
        previewKeyPub: "home/.opscrew/projects/<id>/environments/staging/preview_key.pub",
        shared: {
          architecture: "app/opscrew/architecture.json",
          architectureMd: "app/opscrew/ARCHITECTURE.md",
          scanReportMd: "app/opscrew/SECURITY_SCAN.md",
          scanReportJson: "app/.opscrew/scan.json",
          proxyDir: "app/opscrew/proxy",
          requirementsBase: "app/opscrew/requirements.yaml",
        },
      },
    });
  });

  it("puts a further app's folders under apps/<key>, sharing only the repository's scan", () => {
    const p = resolve({ app: "docs" });
    expect(layout(p)).toEqual({
      root: "app",
      app: "docs",
      environment: "prod",
      projectId: "<id>",
      artefactsDir: "app/opscrew/apps/docs",
      stateDir: "app/.opscrew/apps/docs",
      homeDir: "home/.opscrew",
      projectHomeDir: "home/.opscrew/projects/<id>/apps/docs",
      auditDir: "home/.opscrew/audit",
      files: {
        architecture: "app/opscrew/apps/docs/architecture.json",
        architectureMd: "app/opscrew/apps/docs/ARCHITECTURE.md",
        declared: "app/opscrew/apps/docs/declared.yaml",
        requirements: "app/opscrew/apps/docs/requirements.yaml",
        plan: "app/opscrew/apps/docs/plan.yaml",
        scanReportMd: "app/opscrew/SECURITY_SCAN.md",
        scanReportJson: "app/.opscrew/scan.json",
        securityReport: "app/opscrew/apps/docs/SECURITY_REPORT.md",
        runbook: "app/opscrew/apps/docs/RUNBOOK.md",
        state: "app/.opscrew/apps/docs/state.json",
        approvals: "app/.opscrew/apps/docs/approvals.jsonl",
        costs: "app/.opscrew/apps/docs/costs.jsonl",
        plansDir: "app/.opscrew/apps/docs/plans",
        tfstateDir: "app/.opscrew/apps/docs/tfstate",
        cloudflareRecord: "app/.opscrew/apps/docs/cloudflare.json",
        deployKey: "home/.opscrew/projects/<id>/apps/docs/deploy_key",
        deployKeyPub: "home/.opscrew/projects/<id>/apps/docs/deploy_key.pub",
        knownHosts: "home/.opscrew/projects/<id>/apps/docs/known_hosts",
        statePassphrase: "home/.opscrew/projects/<id>/apps/docs/state_passphrase",
        deploySecrets: "home/.opscrew/projects/<id>/apps/docs/deploy_secrets.json",
        checkKey: "home/.opscrew/projects/<id>/apps/docs/check_key",
        beszelSecrets: "home/.opscrew/projects/<id>/apps/docs/beszel_secrets.json",
        giteaSecrets: "home/.opscrew/projects/<id>/apps/docs/gitea_secrets.json",
        grafanaCloudToken: "home/.opscrew/projects/<id>/apps/docs/grafana_cloud_token",
        previewKey: "home/.opscrew/projects/<id>/apps/docs/preview_key",
        previewKeyPub: "home/.opscrew/projects/<id>/apps/docs/preview_key.pub",
        shared: {
          architecture: "app/opscrew/apps/docs/architecture.json",
          architectureMd: "app/opscrew/apps/docs/ARCHITECTURE.md",
          scanReportMd: "app/opscrew/SECURITY_SCAN.md",
          scanReportJson: "app/.opscrew/scan.json",
          proxyDir: "app/opscrew/apps/docs/proxy",
          requirementsBase: "app/opscrew/apps/docs/requirements.yaml",
        },
      },
    });
    expect(p.projectId).toBe(resolve().projectId);
  });

  it("nests a further app's environment inside the app, sharing the app's files", () => {
    const p = resolve({ app: "docs", environment: "staging" });
    const env = "environments/staging";
    const home = `home/.opscrew/projects/<id>/apps/docs/${env}`;
    expect(layout(p)).toEqual({
      root: "app",
      app: "docs",
      environment: "staging",
      projectId: "<id>",
      artefactsDir: `app/opscrew/apps/docs/${env}`,
      stateDir: `app/.opscrew/apps/docs/${env}`,
      homeDir: "home/.opscrew",
      projectHomeDir: home,
      auditDir: "home/.opscrew/audit",
      files: {
        architecture: "app/opscrew/apps/docs/architecture.json",
        architectureMd: "app/opscrew/apps/docs/ARCHITECTURE.md",
        declared: "app/opscrew/apps/docs/declared.yaml",
        requirements: `app/opscrew/apps/docs/${env}/requirements.yaml`,
        plan: `app/opscrew/apps/docs/${env}/plan.yaml`,
        scanReportMd: "app/opscrew/SECURITY_SCAN.md",
        scanReportJson: "app/.opscrew/scan.json",
        securityReport: `app/opscrew/apps/docs/${env}/SECURITY_REPORT.md`,
        runbook: `app/opscrew/apps/docs/${env}/RUNBOOK.md`,
        state: `app/.opscrew/apps/docs/${env}/state.json`,
        approvals: `app/.opscrew/apps/docs/${env}/approvals.jsonl`,
        costs: `app/.opscrew/apps/docs/${env}/costs.jsonl`,
        plansDir: `app/.opscrew/apps/docs/${env}/plans`,
        tfstateDir: `app/.opscrew/apps/docs/${env}/tfstate`,
        cloudflareRecord: `app/.opscrew/apps/docs/${env}/cloudflare.json`,
        deployKey: `${home}/deploy_key`,
        deployKeyPub: `${home}/deploy_key.pub`,
        knownHosts: `${home}/known_hosts`,
        statePassphrase: `${home}/state_passphrase`,
        deploySecrets: `${home}/deploy_secrets.json`,
        checkKey: `${home}/check_key`,
        beszelSecrets: `${home}/beszel_secrets.json`,
        giteaSecrets: `${home}/gitea_secrets.json`,
        grafanaCloudToken: `${home}/grafana_cloud_token`,
        previewKey: `${home}/preview_key`,
        previewKeyPub: `${home}/preview_key.pub`,
        shared: {
          architecture: "app/opscrew/apps/docs/architecture.json",
          architectureMd: "app/opscrew/apps/docs/ARCHITECTURE.md",
          scanReportMd: "app/opscrew/SECURITY_SCAN.md",
          scanReportJson: "app/.opscrew/scan.json",
          proxyDir: "app/opscrew/apps/docs/proxy",
          requirementsBase: "app/opscrew/apps/docs/requirements.yaml",
        },
      },
    });
    expect(p.files.shared).toEqual(resolve({ app: "docs" }).files.shared);
    expect(toPosixRelative(tmp, tfstateFile(p))).toBe(
      `app/.opscrew/apps/docs/${env}/tfstate/staging.tfstate`,
    );
  });

  it("never gives a further app a file of the first app or of another app, but the scan", () => {
    const all = [
      resolve(),
      resolve({ environment: "docs" }),
      resolve({ app: "docs" }),
      resolve({ app: "docs", environment: "staging" }),
      resolve({ app: "landing" }),
    ];
    const scan = new Set([all[0]?.files.scanReportMd, all[0]?.files.scanReportJson]);
    // An environment shares its app's architecture, proxy additions and base requirements.
    const sharing = [
      [0, 1],
      [2, 3],
    ];
    const owner = new Map<string, number>();
    all.forEach((p, i) => {
      const { shared, ...own } = p.files;
      const dirs = [p.artefactsDir, p.stateDir, p.projectHomeDir];
      for (const file of new Set([...Object.values(own), ...Object.values(shared), ...dirs])) {
        if (scan.has(file)) continue;
        const first = owner.get(file);
        if (first === undefined) owner.set(file, i);
        else expect(sharing, file).toContainEqual([first, i]);
      }
    });
    expect(all.map((p) => p.files.scanReportJson)).toEqual(
      all.map(() => all[0]?.files.scanReportJson),
    );
  });

  it("refuses a key that is not an app key, prod among them", () => {
    const refused = ["Docs", "../docs", "docs/x", "", "a-key-longer-than-16", "con", "lpt9"];
    // opscrew/infra/<key> would be the first app's prod root, the shared modules or a storage
    // root, and OPSCREW_<KEY>_… secrets a service's env file or a site variable.
    const reserved = [
      "prod",
      "production",
      "github-pages",
      "modules",
      "storage",
      "storage-x",
      "backups",
      "backups-x",
    ];
    const siteVariables = ["service", "x-service", "env", "x-env", "env-x"];
    for (const app of [...refused, ...reserved, ...siteVariables]) {
      expect(() => resolve({ app }), app).toThrow(
        expect.objectContaining({
          code: "INVALID_INPUT",
          message: `"${app}" is not an app key: it must be 1-16 lower-case letters, digits or hyphens and start with a letter, and not a name Windows reserves (con, nul, com1…) or one OpsCrew reserves (prod, production, github-pages, modules, storage or backups, a name starting with storage- or backups-, or a name with service or env as one of its hyphen-separated parts, such as service, db-service or env).`,
          hint: "Run `opscrew app list` to see the repository's apps.",
        }),
      );
    }
    for (const app of [
      "docs",
      "landing-2",
      "prods",
      "venv",
      "environment",
      "my-storage",
      "github",
      "modules-2",
    ]) {
      expect(resolve({ app }).app).toBe(app);
    }
  });

  it("checks the key before the environment's name", () => {
    expect(() => resolve({ app: "prod", environment: "Staging" })).toThrow(/not an app key/);
  });
});

describe("tfstateFile", () => {
  it("is prod.tfstate in today's tfstate folder for prod", () => {
    const root = path.join(tmp, "app");
    const p = resolveProjectPaths(root, { env: {}, homedir: tmp });
    expect(tfstateFile(p)).toBe(path.join(root, ".opscrew", "tfstate", "prod.tfstate"));
  });

  it("is <env>.tfstate in the environment's own tfstate folder", () => {
    const root = path.join(tmp, "app");
    const p = resolveProjectPaths(root, { env: {}, homedir: tmp, environment: "staging" });
    expect(toPosixRelative(root, tfstateFile(p))).toBe(
      ".opscrew/environments/staging/tfstate/staging.tfstate",
    );
  });
});

describe("projectIdFor", () => {
  it("is <slug(basename)>-<12 hex of sha256(normalised root)>", () => {
    const root = path.join(tmp, "My Cool_App!");
    const id = projectIdFor(root);
    expect(id).toMatch(/^my-cool-app-[0-9a-f]{12}$/);
    const normalised = isWindows ? root.replace(/^[A-Z]:/, (d) => d.toLowerCase()) : root;
    expect(id).toBe(`my-cool-app-${sha12(normalised)}`);
  });

  it("is stable regardless of trailing separators and relative input", () => {
    const root = path.join(tmp, "app");
    expect(projectIdFor(`${root}${path.sep}`)).toBe(projectIdFor(root));
    expect(projectIdFor(`${root}${path.sep}${path.sep}`)).toBe(projectIdFor(root));
    expect(projectIdFor(path.relative(process.cwd(), root))).toBe(projectIdFor(root));
  });

  it("differs for different roots with the same basename", () => {
    expect(projectIdFor(path.join(tmp, "a", "app"))).not.toBe(
      projectIdFor(path.join(tmp, "b", "app")),
    );
  });

  it("falls back to 'project' when the basename has no usable characters", () => {
    expect(projectIdFor(path.parse(tmp).root)).toMatch(/^project-[0-9a-f]{12}$/);
  });

  it.runIf(isWindows)("lower-cases the Windows drive letter", () => {
    expect(projectIdFor("D:\\Work\\My App")).toBe(projectIdFor("d:\\Work\\My App\\"));
    expect(projectIdFor("D:\\Work\\My App")).toBe(`my-app-${sha12("d:\\Work\\My App")}`);
  });
});

function runGit(cwd: string, args: string[], emptyConfig: string): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_CONFIG_GLOBAL: emptyConfig,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.com",
    },
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

describe("repository-keyed projectIdFor and home migration (#274)", () => {
  let gitConfig: string;

  beforeEach(async () => {
    gitConfig = path.join(tmp, "empty-gitconfig");
    await writeFile(gitConfig, "");
  });

  it("normalises HTTPS, SSH, SCP-like and credentialed remote URLs to the same key", () => {
    const urls = [
      "https://github.com/OpsCrew-Hub/MyApp.git",
      "https://github.com/opscrew-hub/myapp",
      "https://github.com:443/opscrew-hub/myapp.git/",
      "https://token@github.com/opscrew-hub/myapp.git",
      "git@github.com:OpsCrew-Hub/MyApp.git",
      "ssh://git@github.com:22/opscrew-hub/myapp.git",
    ];
    const normalised = urls.map((u) => normaliseGitRemoteUrl(u));
    for (const item of normalised) {
      expect(item).toEqual({ key: "github.com/opscrew-hub/myapp", name: "myapp" });
    }
    // Malformed credentialed URLs must never leak credentials into a fallback key (L3).
    expect(normaliseGitRemoteUrl("https://user:tok3n@git hub.com/a/b.git")).toBeUndefined();
    const id = projectIdFor(path.join(tmp, "x"), () => ({
      commonDir: path.join(tmp, "x", ".git"),
      originUrl: "https://user:tok3n@git hub.com/a/b.git",
      firstCommit: "0123456789abcdef0123456789abcdef01234567",
      worktrees: [path.join(tmp, "x")],
    }));
    expect(id).toMatch(/^repo-[0-9a-f]{12}$/);
  });

  it("gives a git worktree and a second clone the same project id as the first checkout", async () => {
    const bare = path.join(tmp, "origin.git");
    await mkdir(bare, { recursive: true });
    runGit(bare, ["init", "--bare"], gitConfig);

    const first = path.join(tmp, "checkout-one");
    runGit(tmp, ["clone", bare, first], gitConfig);
    await writeFile(path.join(first, "README.md"), "# app\n");
    runGit(first, ["add", "README.md"], gitConfig);
    runGit(first, ["commit", "-m", "init"], gitConfig);
    runGit(first, ["push", "-u", "origin", "HEAD"], gitConfig);

    // A linked git worktree in a different folder with a different basename.
    const worktree = path.join(tmp, "other-branch-wt");
    runGit(first, ["worktree", "add", "-b", "feature", worktree], gitConfig);

    // A second independent clone of the same origin.
    const second = path.join(tmp, "completely-different-name");
    runGit(tmp, ["clone", bare, second], gitConfig);

    const idFirst = projectIdFor(first);
    expect(idFirst).toMatch(/^origin-[0-9a-f]{12}$/);
    expect(projectIdFor(worktree)).toBe(idFirst);
    expect(projectIdFor(second)).toBe(idFirst);

    const home = path.join(tmp, "home");
    prepareProjectHome(first, { env: {}, homedir: home });
    prepareProjectHome(worktree, { env: {}, homedir: home });
    prepareProjectHome(second, { env: {}, homedir: home });
    const p1 = resolveProjectPaths(first, { env: {}, homedir: home });
    const p2 = resolveProjectPaths(worktree, { env: {}, homedir: home });
    const p3 = resolveProjectPaths(second, { env: {}, homedir: home });
    expect(p2.projectHomeDir).toBe(p1.projectHomeDir);
    expect(p3.projectHomeDir).toBe(p1.projectHomeDir);
  });

  it("uses the first commit when a repository has no origin remote", async () => {
    const first = path.join(tmp, "local-repo");
    await mkdir(first, { recursive: true });
    runGit(first, ["init"], gitConfig);
    await writeFile(path.join(first, "README.md"), "# local\n");
    runGit(first, ["add", "README.md"], gitConfig);
    runGit(first, ["commit", "-m", "initial"], gitConfig);

    const worktree = path.join(tmp, "local-wt");
    runGit(first, ["worktree", "add", "-b", "wt", worktree], gitConfig);

    const second = path.join(tmp, "local-clone");
    runGit(tmp, ["clone", first, second], gitConfig);
    runGit(second, ["remote", "remove", "origin"], gitConfig);

    const id = projectIdFor(first);
    expect(id).toMatch(/^repo-[0-9a-f]{12}$/);
    expect(id).not.toBe(legacyProjectIdFor(first));
    expect(projectIdFor(worktree)).toBe(id);
    expect(projectIdFor(second)).toBe(id);
  });

  it("migrates an existing path-keyed home in prepareProjectHome, preserving projectId in marker (B1, L1)", async () => {
    const repo = path.join(tmp, "my-app");
    await mkdir(repo, { recursive: true });
    runGit(repo, ["init"], gitConfig);
    runGit(repo, ["remote", "add", "origin", "https://github.com/example/my-app.git"], gitConfig);

    const home = path.join(tmp, "home");
    const legacyId = legacyProjectIdFor(repo);
    const legacyDir = path.join(home, ".opscrew", "projects", legacyId);
    await mkdir(path.join(legacyDir, "environments", "demo"), { recursive: true });
    await writeFile(path.join(legacyDir, "environments", "demo", "values.json"), '{"A":"1"}\n');

    // resolveProjectPaths alone does NOT migrate or touch the filesystem (L1).
    resolveProjectPaths(repo, { env: {}, homedir: home, environment: "demo" });
    expect(await exists(legacyDir)).toBe(true);

    // prepareProjectHome migrates once and records the legacy id in <home>/project-id (B1).
    const prepared = prepareProjectHome(repo, { env: {}, homedir: home });
    expect(prepared.projectHomeId).toBe(projectIdFor(repo));
    expect(prepared.projectHomeId).not.toBe(legacyId);
    expect(prepared.projectId).toBe(legacyId);
    expect(await exists(legacyDir)).toBe(false);

    const paths = resolveProjectPaths(repo, {
      env: {},
      homedir: home,
      environment: "demo",
      projectHomeId: prepared.projectHomeId,
      projectId: prepared.projectId,
    });
    expect(paths.projectId).toBe(legacyId);
    expect(await readFile(path.join(paths.projectHomeDir, "values.json"), "utf8")).toBe(
      '{"A":"1"}\n',
    );
    expect(
      (
        await readFile(
          path.join(home, ".opscrew", "projects", prepared.projectHomeId, PROJECT_ID_MARKER),
          "utf8",
        )
      ).trim(),
    ).toBe(legacyId);
  });

  it("migrates an earlier no-remote repo-<hash> home when origin is later added (L2)", async () => {
    const repo = path.join(tmp, "no-remote-then-origin");
    await mkdir(repo, { recursive: true });
    runGit(repo, ["init"], gitConfig);
    await writeFile(path.join(repo, "README.md"), "# app\n");
    runGit(repo, ["add", "README.md"], gitConfig);
    runGit(repo, ["commit", "-m", "init"], gitConfig);

    const home = path.join(tmp, "home");
    const commitId = projectIdFor(repo);
    expect(commitId).toMatch(/^repo-[0-9a-f]{12}$/);
    const commitDir = path.join(home, ".opscrew", "projects", commitId);
    await mkdir(commitDir, { recursive: true });
    await writeFile(path.join(commitDir, "deploy_key"), "commit-key\n");

    // Now add an origin remote: prepareProjectHome must migrate repo-<hash> to the origin id.
    runGit(repo, ["remote", "add", "origin", "https://github.com/example/later.git"], gitConfig);
    const prepared = prepareProjectHome(repo, { env: {}, homedir: home });
    expect(prepared.projectHomeId).toMatch(/^later-[0-9a-f]{12}$/);
    expect(prepared.projectId).toBe(commitId);
    expect(await exists(commitDir)).toBe(false);
    expect(
      await readFile(
        path.join(home, ".opscrew", "projects", prepared.projectHomeId, "deploy_key"),
        "utf8",
      ),
    ).toBe("commit-key\n");
  });

  it("stops and names both homes with their checkouts and next steps when two homes exist (L5)", async () => {
    const repo = path.join(tmp, "shop");
    await mkdir(repo, { recursive: true });
    runGit(repo, ["init"], gitConfig);
    runGit(repo, ["remote", "add", "origin", "https://github.com/example/shop.git"], gitConfig);
    await writeFile(path.join(repo, "README.md"), "# shop\n");
    runGit(repo, ["add", "README.md"], gitConfig);
    runGit(repo, ["commit", "-m", "init"], gitConfig);

    const worktree = path.join(tmp, "shop-wt");
    runGit(repo, ["worktree", "add", "-b", "wt", worktree], gitConfig);

    const home = path.join(tmp, "home");
    const projectsDir = path.join(home, ".opscrew", "projects");
    const legacyA = path.join(projectsDir, legacyProjectIdFor(repo));
    const legacyB = path.join(projectsDir, legacyProjectIdFor(worktree));
    const targetDir = path.join(projectsDir, projectIdFor(repo));
    await mkdir(legacyA, { recursive: true });
    await mkdir(legacyB, { recursive: true });
    await writeFile(path.join(legacyA, "deploy_key"), "key-a\n");
    await writeFile(path.join(legacyB, "deploy_key"), "key-b\n");

    let caught: unknown;
    try {
      prepareProjectHome(repo, { env: {}, homedir: home });
    } catch (error) {
      caught = error;
    }
    expect(caught).toMatchObject({
      code: "PHASE_PRECONDITION",
      message: expect.stringContaining(legacyA),
      hint: expect.stringContaining(`Rename the one to keep to ${targetDir}`),
    });
    expect((caught as Error).message).toContain(legacyB);
    expect((caught as Error).message).toContain(`checkout ${repo}`);
    expect((caught as { hint?: string }).hint).toContain(
      `move the others outside ${projectsDir} (don't delete them: they hold deploy keys and secrets)`,
    );
    // Neither home was modified or merged.
    expect(await readFile(path.join(legacyA, "deploy_key"), "utf8")).toBe("key-a\n");
    expect(await readFile(path.join(legacyB, "deploy_key"), "utf8")).toBe("key-b\n");

    // Also stops when the migrated target home and a second checkout's legacy home both exist.
    await rm(legacyA, { recursive: true, force: true });
    await mkdir(targetDir, { recursive: true });
    await writeFile(path.join(targetDir, "deploy_key"), "key-target\n");

    let caughtTarget: unknown;
    try {
      prepareProjectHome(worktree, { env: {}, homedir: home });
    } catch (error) {
      caughtTarget = error;
    }
    expect(caughtTarget).toMatchObject({
      code: "PHASE_PRECONDITION",
      message: expect.stringContaining(targetDir),
    });
    expect((caughtTarget as Error).message).toContain(legacyB);
    expect(await readFile(path.join(targetDir, "deploy_key"), "utf8")).toBe("key-target\n");
    expect(await readFile(path.join(legacyB, "deploy_key"), "utf8")).toBe("key-b\n");
  });

  it("wraps a failed rename in an OpsCrewError saying nothing moved (L6)", async () => {
    const repo = path.join(tmp, "locked-app");
    await mkdir(repo, { recursive: true });
    const home = path.join(tmp, "home");
    const legacyDir = path.join(home, ".opscrew", "projects", legacyProjectIdFor(repo));
    await mkdir(legacyDir, { recursive: true });

    expect(() =>
      prepareProjectHome(repo, {
        env: {},
        homedir: home,
        readGitRepo: () => ({
          commonDir: path.join(repo, ".git"),
          originUrl: "https://github.com/example/locked-app.git",
          worktrees: [repo],
        }),
        rename: () => {
          throw Object.assign(new Error("EPERM: operation not permitted"), { code: "EPERM" });
        },
      }),
    ).toThrow(
      expect.objectContaining({
        code: "PHASE_PRECONDITION",
        message: expect.stringContaining("Nothing was moved"),
        hint: expect.stringContaining("Close any other OpsCrew commands"),
      }),
    );
  });

  it("caches prepared home so resolveProjectPaths reads git zero times (B2)", async () => {
    const repo = path.join(tmp, "cached-app");
    await mkdir(repo, { recursive: true });
    const home = path.join(tmp, "home");
    let gitReads = 0;
    const prepared = prepareProjectHome(repo, {
      env: {},
      homedir: home,
      readGitRepo: () => {
        gitReads += 1;
        return {
          commonDir: path.join(repo, ".git"),
          originUrl: "https://github.com/example/cached-app.git",
          firstCommit: "a".repeat(40),
          worktrees: [repo],
        };
      },
    });
    expect(gitReads).toBe(1);

    const p1 = resolveProjectPaths(repo, { env: {}, homedir: home });
    const p2 = resolveProjectPaths(repo, { env: {}, homedir: home, environment: "staging" });
    expect(p1.projectHomeDir).toBe(path.join(home, ".opscrew", "projects", prepared.projectHomeId));
    expect(p1.projectId).toBe(prepared.projectId);
    expect(p2.projectHomeDir).toBe(
      path.join(home, ".opscrew", "projects", prepared.projectHomeId, "environments", "staging"),
    );
    expect(gitReads).toBe(1);
  });

  it("writes the project-id marker before rename so a concurrent command sees the legacy id (L1)", async () => {
    const repo = path.join(tmp, "concurrent-app");
    await mkdir(repo, { recursive: true });
    const home = path.join(tmp, "home");
    const legacyId = legacyProjectIdFor(repo);
    const legacyDir = path.join(home, ".opscrew", "projects", legacyId);
    await mkdir(legacyDir, { recursive: true });
    await writeFile(path.join(legacyDir, "deploy_key"), "k\n");

    let concurrentSeen: string | undefined;
    const prepared = prepareProjectHome(repo, {
      env: {},
      homedir: home,
      readGitRepo: () => ({
        commonDir: path.join(repo, ".git"),
        originUrl: "https://github.com/example/concurrent-app.git",
        firstCommit: "b".repeat(40),
        worktrees: [repo],
      }),
      rename: (from, to) => {
        renameSync(from, to);
        // Simulate a concurrent process entering prepareProjectHome immediately after rename.
        const second = prepareProjectHome(repo, {
          env: {},
          homedir: home,
          readGitRepo: () => ({
            commonDir: path.join(repo, ".git"),
            originUrl: "https://github.com/example/concurrent-app.git",
            firstCommit: "b".repeat(40),
            worktrees: [repo],
          }),
        });
        concurrentSeen = second.projectId;
      },
    });

    expect(prepared.projectId).toBe(legacyId);
    expect(concurrentSeen).toBe(legacyId);
    const markerText = await readFile(
      path.join(home, ".opscrew", "projects", prepared.projectHomeId, PROJECT_ID_MARKER),
      "utf8",
    );
    expect(markerText.trim()).toBe(legacyId);
  });

  it("stops and names the earlier home when origin is renamed or removed via first-commit marker (L2)", async () => {
    const repo = path.join(tmp, "renamed-origin");
    await mkdir(repo, { recursive: true });
    runGit(repo, ["init"], gitConfig);
    runGit(repo, ["remote", "add", "origin", "https://github.com/org-a/shop.git"], gitConfig);
    await writeFile(path.join(repo, "README.md"), "# shop\n");
    runGit(repo, ["add", "README.md"], gitConfig);
    runGit(repo, ["commit", "-m", "init"], gitConfig);

    const home = path.join(tmp, "home");
    const oldId = projectIdFor(repo);
    const oldDir = path.join(home, ".opscrew", "projects", oldId);
    await mkdir(oldDir, { recursive: true });
    // First prepare records project-id and first-commit inside oldDir.
    prepareProjectHome(repo, { env: {}, homedir: home });
    expect(await exists(path.join(oldDir, FIRST_COMMIT_MARKER))).toBe(true);

    // Now rename origin: targetDir is missing, so prepareProjectHome must stop and name oldDir.
    runGit(repo, ["remote", "set-url", "origin", "https://github.com/org-b/shop.git"], gitConfig);
    const newId = projectIdFor(repo);
    const newDir = path.join(home, ".opscrew", "projects", newId);
    expect(newId).not.toBe(oldId);

    expect(() => prepareProjectHome(repo, { env: {}, homedir: home })).toThrow(
      expect.objectContaining({
        code: "PHASE_PRECONDITION",
        message: expect.stringContaining(oldDir),
        hint: expect.stringContaining(newDir),
      }),
    );
    // Never moved automatically.
    expect(await exists(oldDir)).toBe(true);
    expect(await exists(newDir)).toBe(false);
  });

  it("stops on an unmigrated <slug>-<12hex> home without a marker, but ignores unrelated <slug>-<other>-<12hex> homes (L3, NL1)", async () => {
    const repo = path.join(tmp, "second-clone");
    await mkdir(repo, { recursive: true });
    const home = path.join(tmp, "home");
    const projectsDir = path.join(home, ".opscrew", "projects");
    const readRepo = () => ({
      commonDir: path.join(repo, ".git"),
      originUrl: "https://github.com/example/shop.git",
      firstCommit: "c".repeat(40),
      worktrees: [repo],
    });

    // Unrelated repository whose name starts with `shop-` must NOT stop `shop`.
    const unrelatedLegacy = path.join(projectsDir, "shop-admin-1234567890ab");
    await mkdir(unrelatedLegacy, { recursive: true });
    await writeFile(path.join(unrelatedLegacy, "deploy_key"), "admin-key\n");

    const ok = prepareProjectHome(repo, { env: {}, homedir: home, readGitRepo: readRepo });
    expect(ok.projectHomeId).toBe(projectIdFor(repo, readRepo));
    expect(ok.projectId).toBe(ok.projectHomeId);

    // Exact legacy `<slug>-<12hex>` without a marker STILL stops `shop`.
    clearProjectHomeCache();
    const firstCloneLegacy = path.join(projectsDir, "shop-1234567890ab");
    await mkdir(firstCloneLegacy, { recursive: true });
    await writeFile(path.join(firstCloneLegacy, "deploy_key"), "old-key\n");

    expect(() =>
      prepareProjectHome(repo, { env: {}, homedir: home, readGitRepo: readRepo }),
    ).toThrow(
      expect.objectContaining({
        code: "PHASE_PRECONDITION",
        message: expect.stringContaining(firstCloneLegacy),
      }),
    );
    expect(await exists(firstCloneLegacy)).toBe(true);
  });

  it("rejects a damaged project-id marker with ARTIFACT_INVALID naming the file (L4)", async () => {
    const repo = path.join(tmp, "bad-marker");
    await mkdir(repo, { recursive: true });
    const home = path.join(tmp, "home");
    const readRepo = () => ({
      commonDir: path.join(repo, ".git"),
      originUrl: "https://github.com/example/bad-marker.git",
      worktrees: [repo],
    });
    const id = projectIdFor(repo, readRepo);
    const targetDir = path.join(home, ".opscrew", "projects", id);
    await mkdir(targetDir, { recursive: true });
    const markerFile = path.join(targetDir, PROJECT_ID_MARKER);
    await writeFile(markerFile, "../invalid id!\n");

    expect(() =>
      prepareProjectHome(repo, { env: {}, homedir: home, readGitRepo: readRepo }),
    ).toThrow(
      expect.objectContaining({
        code: "ARTIFACT_INVALID",
        message: expect.stringContaining(markerFile),
        hint: expect.stringContaining("opscrew secrets restore"),
      }),
    );
  });
});

describe("files of the project's own folder that OpsCrew recorded (#641)", () => {
  const COMMIT = "0123456789abcdef0123456789abcdef01234567";

  /** A checkout whose folder was `~/.opscrew/projects/<folder>-<hash>`, and OpsCrew's home. */
  async function legacyProject(folder = "my-checkout", firstCommit?: string) {
    const root = path.join(tmp, folder);
    await mkdir(root, { recursive: true });
    const homeDir = path.join(tmp, "home", ".opscrew");
    const projects = path.join(homeDir, "projects");
    const former = path.join(projects, legacyProjectIdFor(root));
    await mkdir(former, { recursive: true });
    await writeFile(path.join(former, "deploy_key"), "a placeholder\n");
    const env = { OPSCREW_HOME: homeDir };
    const move = (originUrl: string | undefined = "https://github.com/example/shop.git") =>
      prepareProjectHome(root, {
        env,
        readGitRepo: () => ({
          commonDir: path.join(root, ".git"),
          ...(originUrl === "" ? {} : { originUrl }),
          ...(firstCommit === undefined ? {} : { firstCommit }),
          worktrees: [root],
        }),
      });
    const paths = () => resolveProjectPaths(root, { env });
    return { root, homeDir, projects, former, move, paths };
  }

  it("reads a path into the folder the project was moved from as today's file", async () => {
    const p = await legacyProject();
    const recorded = path.join(p.former, "deploy_key");
    p.move();
    const { files, projectHomeDir } = p.paths();
    expect(projectHomeDir).not.toBe(p.former);
    expect(currentProjectFile(p.paths(), recorded)).toBe(files.deployKey);
    expect(await exists(files.deployKey)).toBe(true);
    // A further app's and an environment's files are inside the same folder.
    for (const below of [
      ["apps", "api", "deploy_key"],
      ["environments", "staging", "deploy_key"],
    ]) {
      expect(currentProjectFile(p.paths(), path.join(p.former, ...below))).toBe(
        path.join(projectHomeDir, ...below),
      );
    }
    // One that is missing there too is named where it belongs.
    expect(currentProjectFile(p.paths(), path.join(p.former, "gone"))).toBe(
      path.join(projectHomeDir, "gone"),
    );
  });

  it("knows the folder of a repository that got its origin later, by its first commit", async () => {
    const p = await legacyProject("later", COMMIT);
    p.move("");
    const between = p.paths().files.deployKey;
    expect(path.basename(path.dirname(between))).toMatch(/^repo-[0-9a-f]{12}$/);
    p.move();
    expect(p.paths().files.deployKey).not.toBe(between);
    expect(currentProjectFile(p.paths(), between)).toBe(p.paths().files.deployKey);
  });

  it("keeps every other path as it was recorded", async () => {
    const p = await legacyProject();
    p.move();
    const name = path.basename(p.former);
    const others = [
      "~/.ssh/id_ed25519",
      "/home/ana/.ssh/id_ed25519",
      "C:\\Users\\Ana\\.ssh\\id_ed25519",
      // Another project's folder, also one whose name only looks like the former one.
      path.join(p.projects, "blog-0123456789ab", "deploy_key"),
      path.join(p.projects, `${name.slice(0, -1)}${name.endsWith("0") ? "1" : "0"}`, "deploy_key"),
      path.join(p.projects, `${name}-old`, "deploy_key"),
      // The same names under another folder.
      path.join(tmp, "backup", "projects", name, "deploy_key"),
      `${p.former}/../blog-0123456789ab/deploy_key`,
      `${p.former}/sub/../../blog/deploy_key`,
      "~/.opscrew/this-project/../blog/deploy_key",
      "~/.opscrew/this-project/",
      p.former,
    ];
    for (const other of others) {
      expect(currentProjectFile(p.paths(), other)).toBe(other);
      expect(recordedProjectFile(p.paths(), other)).toBe(other);
    }
  });

  it("never takes another project's key when that one has the former folder's name now", async () => {
    const p = await legacyProject();
    const recorded = path.join(p.former, "deploy_key");
    p.move();
    // A project started in the folder this one's checkout was in before.
    await mkdir(p.former, { recursive: true });
    await writeFile(recorded, "another project's\n");
    expect(currentProjectFile(p.paths(), recorded)).toBe(p.paths().files.deployKey);
  });

  describe("the folder's own list of its names", () => {
    const STORE = "https://github.com/example/store.git";

    /** Follows the stop's own hint: renames the folder it names to the one it asks for. */
    async function followStop(move: () => unknown): Promise<string> {
      let hint = "";
      try {
        move();
      } catch (error) {
        hint = (error as { hint?: string }).hint ?? "";
      }
      const [, from = "", to = ""] = /`mv "([^"]+)" "([^"]+)"`/.exec(hint) ?? [];
      expect(from).not.toBe("");
      await rename(from, to);
      return to;
    }

    it("finds the key after the repository is renamed and the folder renamed as the stop says", async () => {
      const p = await legacyProject("renamed", COMMIT);
      p.move();
      const recorded = p.paths().files.deployKey;
      const store = await followStop(() => p.move(STORE));
      p.move(STORE);
      expect(p.paths().projectHomeDir).toBe(store);
      expect(currentProjectFile(p.paths(), recorded)).toBe(p.paths().files.deployKey);
      expect(await exists(p.paths().files.deployKey)).toBe(true);
      // The first folder's name is still known, and another project's is not.
      expect(currentProjectFile(p.paths(), path.join(p.former, "deploy_key"))).toBe(
        p.paths().files.deployKey,
      );
      const other = path.join(p.projects, "shop-0123456789ab", "deploy_key");
      expect(currentProjectFile(p.paths(), other)).toBe(other);
    });

    it("gives the name to a folder an earlier OpsCrew moved, when it stops for it", async () => {
      const p = await legacyProject("earlier", COMMIT);
      p.move();
      const recorded = p.paths().files.deployKey;
      // The folder as an OpsCrew without the list left it.
      await rm(path.join(p.paths().projectHomeDir, FOLDER_NAMES_FILE), { force: true });
      await followStop(() => p.move(STORE));
      p.move(STORE);
      expect(currentProjectFile(p.paths(), recorded)).toBe(p.paths().files.deployKey);
    });

    it("knows a folder an earlier OpsCrew moved by its project-id, without a list", async () => {
      const p = await legacyProject("marked");
      p.move();
      const { projectHomeDir, files } = p.paths();
      await rm(path.join(projectHomeDir, FOLDER_NAMES_FILE), { force: true });
      // The checkout moved as well, so its path no longer says the name.
      const elsewhere = { ...p.paths(), root: path.join(tmp, "moved-checkout") };
      expect(currentProjectFile(elsewhere, path.join(p.former, "deploy_key"))).toBe(
        files.deployKey,
      );
    });

    it("has the old name before the rename, whole, also when the rename is cut off", async () => {
      const p = await legacyProject("cut-off");
      const name = path.basename(p.former);
      const readRepo = () => ({
        commonDir: path.join(p.root, ".git"),
        originUrl: "https://github.com/example/shop.git",
        worktrees: [p.root],
      });
      const env = { OPSCREW_HOME: p.homeDir };
      expect(() =>
        prepareProjectHome(p.root, {
          env,
          readGitRepo: readRepo,
          rename: () => {
            throw new Error("cut off");
          },
        }),
      ).toThrow("Nothing was moved");
      const list = path.join(p.former, FOLDER_NAMES_FILE);
      expect(await readFile(list, "utf8")).toBe(`${name}\n`);
      p.move();
      const today = p.paths().projectHomeDir;
      const names = await readFile(path.join(today, FOLDER_NAMES_FILE), "utf8");
      expect(names).toBe(`${name}\n${path.basename(today)}\n`);
      // Another command adds nothing, and nothing half-written is left.
      p.move();
      expect(await readFile(path.join(today, FOLDER_NAMES_FILE), "utf8")).toBe(names);
      expect((await readdir(today)).filter((file) => file.startsWith(FOLDER_NAMES_FILE))).toEqual([
        FOLDER_NAMES_FILE,
      ]);
    });

    it("skips a line that is no folder's name", async () => {
      const p = await legacyProject("damaged");
      p.move();
      const { projectHomeDir, files } = p.paths();
      await writeFile(
        path.join(projectHomeDir, FOLDER_NAMES_FILE),
        "..\n../blog\n\n/etc\nstore-0123456789ab\r\n",
      );
      expect(
        currentProjectFile(p.paths(), path.join(p.projects, "store-0123456789ab", "deploy_key")),
      ).toBe(files.deployKey);
      const blog = path.join(p.projects, "blog", "deploy_key");
      expect(currentProjectFile(p.paths(), blog)).toBe(blog);
    });
  });

  it("follows a path another computer's OpsCrew recorded, by this project's names only", async () => {
    const p = await legacyProject();
    p.move();
    const { projectHomeDir, files } = p.paths();
    const today = path.basename(projectHomeDir);
    const former = path.basename(p.former);
    for (const name of [today, former]) {
      for (const recorded of [
        `/home/opscrew-test-ana/.opscrew/projects/${name}/deploy_key`,
        `/Users/opscrew-test-ana/.opscrew/projects/${name}/deploy_key`,
        `C:\\Users\\opscrew-test-ana\\.opscrew\\projects\\${name}\\deploy_key`,
      ]) {
        expect(currentProjectFile(p.paths(), recorded)).toBe(files.deployKey);
      }
    }
    const staging = `/home/opscrew-test-ana/.opscrew/projects/${today}/environments/staging/deploy_key`;
    expect(currentProjectFile(p.paths(), staging)).toBe(
      path.join(projectHomeDir, "environments", "staging", "deploy_key"),
    );
    for (const other of [
      // Another project's, a folder that isn't OpsCrew's, and one that leads out.
      "/home/opscrew-test-ana/.opscrew/projects/blog-0123456789ab/deploy_key",
      `/home/opscrew-test-ana/backup/projects/${today}/deploy_key`,
      `/home/opscrew-test-ana/.opscrew/projects/${today}/../blog/deploy_key`,
      `/home/opscrew-test-ana/.opscrew/projects/${today}`,
    ]) {
      expect(currentProjectFile(p.paths(), other)).toBe(other);
    }
  });

  it("keeps a path into another OpsCrew folder while something is there", async () => {
    const p = await legacyProject();
    p.move();
    const { projectHomeDir, files } = p.paths();
    const folder = path.join(tmp, "ana", ".opscrew", "projects", path.basename(projectHomeDir));
    const recorded = path.join(folder, "deploy_key");
    await mkdir(folder, { recursive: true });
    await writeFile(recorded, "a placeholder\n");
    expect(currentProjectFile(p.paths(), recorded)).toBe(recorded);
    await rm(recorded);
    expect(currentProjectFile(p.paths(), recorded)).toBe(files.deployKey);
  });

  it("keeps two clones of one repository to one folder, and to each clone's own former name", async () => {
    const first = await legacyProject("clone-one");
    const second = await legacyProject("clone-two");
    // What the stop for a second clone asks of the user: rename the folder to the repository's.
    await rm(first.former, { recursive: true });
    const recorded = path.join(second.former, "deploy_key");
    second.move();
    first.move();
    const today = second.paths().files.deployKey;
    expect(first.paths().files.deployKey).toBe(today);
    expect(currentProjectFile(second.paths(), recorded)).toBe(today);
    // The first clone's own former folder is gone: its record still finds the shared one.
    expect(currentProjectFile(first.paths(), path.join(first.former, "deploy_key"))).toBe(today);
  });

  it("records a file of the folder from that folder, and finds it after another move", async () => {
    const p = await legacyProject();
    p.move();
    const kept = recordedProjectFile(p.paths(), p.paths().files.deployKey);
    expect(kept).toBe("~/.opscrew/this-project/deploy_key");
    expect(currentProjectFile(p.paths(), kept)).toBe(p.paths().files.deployKey);
    // Another computer, whose OpsCrew home and checkout are elsewhere.
    const other = resolveProjectPaths(path.join(tmp, "elsewhere"), {
      env: { OPSCREW_HOME: path.join(tmp, "other-home") },
      projectHomeId: "shop-0123456789ab",
      environment: "staging",
    });
    expect(currentProjectFile(other, kept)).toBe(
      path.join(tmp, "other-home", "projects", "shop-0123456789ab", "deploy_key"),
    );
    expect(recordedProjectFile(other, other.files.deployKey)).toBe(
      "~/.opscrew/this-project/environments/staging/deploy_key",
    );
  });

  it.skipIf(isWindows)("never follows a link out of the folder", async () => {
    const p = await legacyProject();
    const outside = path.join(tmp, "outside_key");
    await writeFile(outside, "a placeholder\n");
    await symlink(outside, path.join(p.former, "linked_key"));
    const recorded = path.join(p.former, "linked_key");
    p.move();
    expect(currentProjectFile(p.paths(), recorded)).toBe(recorded);
    const today = path.join(p.paths().projectHomeDir, "linked_key");
    expect(recordedProjectFile(p.paths(), today)).toBe(today);
  });

  it.skipIf(isWindows)("matches a Windows path with WSL's, whatever its case", () => {
    const paths = resolveProjectPaths("/work/shop", {
      env: { OPSCREW_HOME: "/mnt/c/Users/Ana/.opscrew" },
      projectHomeId: "shop-0123456789ab",
    });
    const today = "/mnt/c/Users/Ana/.opscrew/projects/shop-0123456789ab/deploy_key";
    const former = legacyProjectIdFor("/work/shop");
    for (const recorded of [
      "C:\\Users\\Ana\\.opscrew\\projects\\shop-0123456789ab\\deploy_key",
      "c:/users/ana/.opscrew/projects/shop-0123456789ab/deploy_key",
      `C:\\Users\\Ana\\.opscrew\\projects\\${former}\\deploy_key`,
      `/mnt/c/Users/Ana/.opscrew/projects/${former}/deploy_key`,
      // Another drive, user or spelling, where nothing is: another computer's folder.
      "D:\\Users\\Ana\\.opscrew\\projects\\shop-0123456789ab\\deploy_key",
      "C:\\Users\\Ben\\.opscrew\\projects\\shop-0123456789ab\\deploy_key",
      `/mnt/c/users/ana/.opscrew/projects/${former}/deploy_key`,
    ]) {
      expect(currentProjectFile(paths, recorded)).toBe(today);
    }
    for (const recorded of [
      "C:\\Users\\Ben\\.opscrew\\projects\\blog-0123456789ab\\deploy_key",
      `C:\\Users\\Ana\\.opscrew\\projects\\${former}\\..\\blog\\deploy_key`,
    ]) {
      expect(currentProjectFile(paths, recorded)).toBe(recorded);
    }
  });

  it.runIf(isWindows)("matches a Windows path whatever its case and slashes", async () => {
    const p = await legacyProject();
    const recorded = path.join(p.former, "deploy_key");
    p.move();
    const today = p.paths().files.deployKey;
    expect(
      currentProjectFile(p.paths(), recorded.toUpperCase().replace("DEPLOY_KEY", "deploy_key")),
    ).toBe(today);
    expect(currentProjectFile(p.paths(), recorded.replaceAll("\\", "/"))).toBe(today);
    const [, drive = "", rest = ""] = /^([A-Za-z]):(.*)$/s.exec(recorded) ?? [];
    const wsl = `/mnt/${drive.toLowerCase()}${rest.replaceAll("\\", "/")}`;
    expect(currentProjectFile(p.paths(), wsl)).toBe(today);
    expect(currentProjectFile(p.paths(), `${path.posix.dirname(wsl)}/..\\..\\blog`)).toBe(
      `${path.posix.dirname(wsl)}/..\\..\\blog`,
    );
  });
});

describe("ensureStateDir", () => {
  it("creates .opscrew/ with a .gitignore containing *", async () => {
    const p = resolveProjectPaths(tmp, { env: {}, homedir: tmp });
    await ensureStateDir(p);
    expect((await stat(p.stateDir)).isDirectory()).toBe(true);
    const ignore = await readFile(path.join(p.stateDir, ".gitignore"), "utf8");
    expect(ignore.trim()).toBe("*");
    // idempotent
    await ensureStateDir(p);
    expect((await readFile(path.join(p.stateDir, ".gitignore"), "utf8")).trim()).toBe("*");
  });

  it("keeps an existing .gitignore", async () => {
    const p = resolveProjectPaths(tmp, { env: {}, homedir: tmp });
    await ensureStateDir(p);
    await writeFile(path.join(p.stateDir, ".gitignore"), "*\n!keep\n");
    await ensureStateDir(p);
    expect(await readFile(path.join(p.stateDir, ".gitignore"), "utf8")).toBe("*\n!keep\n");
  });
});

describe("toPosixRelative", () => {
  it("returns a forward-slash path relative to the root", () => {
    const root = path.join(tmp, "app");
    expect(toPosixRelative(root, path.join(root, "opscrew", "infra", "main.tf"))).toBe(
      "opscrew/infra/main.tf",
    );
    expect(toPosixRelative(root, root)).toBe("");
    expect(toPosixRelative(root, path.join(tmp, "other", "x.txt"))).toBe("../other/x.txt");
  });
});

describe("stripBom", () => {
  it("removes a leading byte order mark only", () => {
    const bom = String.fromCharCode(0xfeff);
    expect(stripBom(`${bom}name: shop`)).toBe("name: shop");
    expect(stripBom(`name: shop${bom}`)).toBe(`name: shop${bom}`);
    expect(stripBom("")).toBe("");
  });
});

describe("readTextIfExists and exists", () => {
  it("read a file's text and tell that it exists", async () => {
    const file = path.join(tmp, "notes.txt");
    await writeFile(file, "grüße\n");
    await expect(readTextIfExists(file)).resolves.toBe("grüße\n");
    await expect(exists(file)).resolves.toBe(true);
    await expect(exists(tmp)).resolves.toBe(true);
  });

  it("give undefined and false for a missing file", async () => {
    const file = path.join(tmp, "missing.txt");
    await expect(readTextIfExists(file)).resolves.toBeUndefined();
    await expect(exists(file)).resolves.toBe(false);
  });

  it("throw any other read error", async () => {
    await expect(readTextIfExists(tmp)).rejects.toMatchObject({ code: "EISDIR" });
  });
});
