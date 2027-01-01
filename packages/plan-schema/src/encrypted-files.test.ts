// Feature 127: `environment.encryptedFiles` on plans (T12705, FR-12707).
import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { previewPlanOf } from "./__fixtures__/preview-plan";
import {
  DeployPlanSchema,
  EncryptedFileMountSchema,
  isAtOrInside,
  MAX_ENCRYPTED_FILES,
  parseArtifact,
  serializeArtifact,
} from "./index";

const FIXTURES = new URL("./__fixtures__/", import.meta.url);
const loadPlan = async (name = "plan.yaml") =>
  parseArtifact("plan", await readFile(new URL(name, FIXTURES), "utf8"), name);

const JSON_FILE = { file: "config/service.enc.json", mountPath: "/app/config/service.json" };

function issuesOf(plan: unknown): string[] {
  const result = DeployPlanSchema.safeParse(plan);
  return result.success
    ? []
    : result.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`);
}

describe("one file of environment.encryptedFiles", () => {
  const accepts = (mount: object) => EncryptedFileMountSchema.safeParse(mount).success;

  it("has a path in the repository and one in the container", () => {
    expect(EncryptedFileMountSchema.parse(JSON_FILE)).toEqual(JSON_FILE);
    expect(accepts({ file: "certs/ca.key.secret", mountPath: "/run/secrets/ca.key" })).toBe(true);
    expect(accepts({ file: JSON_FILE.file })).toBe(false);
    expect(accepts({ mountPath: JSON_FILE.mountPath })).toBe(false);
    expect(accepts({ ...JSON_FILE, mode: "0644" })).toBe(false);
  });

  it("refuses a repository path that leaves the app's folder", () => {
    for (const file of [
      "/etc/passwd",
      "../other/secret.json",
      "config/../../secret.json",
      "./config/a.json",
      "C:/a.json",
      "config\\a.json",
      "config/",
      "-a.json",
      "my file.json",
      ".git/config",
      ".opscrew/state.json",
      "",
    ]) {
      expect(accepts({ ...JSON_FILE, file }), file).toBe(false);
    }
  });

  it("refuses a container path that isn't a file's own absolute one", () => {
    for (const mountPath of [
      "config/a.json",
      "/",
      "/app/",
      "/app//a.json",
      "/app/../etc/passwd",
      "/app/./a.json",
      "/app/a b.json",
      "/app/$HOME",
      "/app/a:ro",
      "/app/a,b",
      "/proc/self/a",
      "/sys/a",
      "/dev/null",
      "/etc/hosts",
      "/.opscrew/a",
      "/run/opscrew/a",
      `/${"a".repeat(200)}`,
    ]) {
      expect(accepts({ ...JSON_FILE, mountPath }), mountPath).toBe(false);
    }
  });
});

describe("environment.encryptedFiles on a plan", () => {
  it("is absent by default, and a plan without it is written as before", async () => {
    const plan = await loadPlan();
    expect(plan.environment?.encryptedFiles).toBeUndefined();
    expect(serializeArtifact("plan", plan)).not.toContain("encryptedFiles");
  });

  it("is kept with a runner of the user's own, beside encryptedEnvFile or alone", async () => {
    const base = await loadPlan();
    const environment = { runner: "server", encryptedFiles: [JSON_FILE] };
    expect(DeployPlanSchema.parse({ ...base, environment }).environment?.encryptedFiles).toEqual([
      JSON_FILE,
    ]);
    expect(
      issuesOf({ ...base, environment: { ...environment, encryptedEnvFile: ".env.production" } }),
    ).toEqual([]);
  });

  it("refuses what encryptedEnvFile refuses, naming this setting", async () => {
    const base = await loadPlan();
    const own = await loadPlan("before-placement/plan-own.yaml");
    const preview = previewPlanOf(base);
    const encryptedFiles = [JSON_FILE];
    const refused = {
      'not "github"': { ...base, environment: { encryptedFiles } },
      "Docker Swarm": {
        ...own,
        target: { ...own.target, swarm: true },
        environment: { runner: "server", encryptedFiles },
      },
      "preview environment": {
        ...preview,
        environment: { ...preview.environment, encryptedFiles },
      },
    };
    for (const [why, plan] of Object.entries(refused)) {
      const found = issuesOf(plan).filter((line) =>
        line.startsWith("environment.encryptedFiles: "),
      );
      expect(found, why).toHaveLength(1);
      expect(found[0]).toContain(why);
      expect(found[0]).toContain("remove environment.encryptedFiles");
    }
  });

  it("refuses an empty list and a longer one than a deploy opens", async () => {
    const base = await loadPlan();
    const of = (count: number) =>
      Array.from({ length: count }, (_, at) => ({
        file: `config/${at}.json`,
        mountPath: `/app/config/${at}.json`,
      }));
    const plan = (encryptedFiles: unknown) => ({
      ...base,
      environment: { runner: "server", encryptedFiles },
    });
    expect(issuesOf(plan([]))).toHaveLength(1);
    expect(issuesOf(plan(of(MAX_ENCRYPTED_FILES)))).toEqual([]);
    expect(issuesOf(plan(of(MAX_ENCRYPTED_FILES + 1)))).toHaveLength(1);
  });

  it("refuses two files at one path, and one inside the other", async () => {
    const base = await loadPlan();
    const second = (mountPath: string) =>
      issuesOf({
        ...base,
        environment: {
          runner: "server",
          encryptedFiles: [JSON_FILE, { file: "config/b.json", mountPath }],
        },
      });
    expect(second("/app/config/b.json")).toEqual([]);
    expect(second("/app/config/service.json.bak")).toEqual([]);
    expect(second(JSON_FILE.mountPath)[0]).toContain("is also the path of config/service.enc.json");
    expect(second("/app/config/service.json/b")[0]).toContain("inside one another");
    expect(second("/app/config")[0]).toContain("inside one another");
  });

  it("refuses the file that encryptedEnvFile names", async () => {
    const base = await loadPlan();
    expect(
      issuesOf({
        ...base,
        environment: {
          runner: "server",
          encryptedEnvFile: ".env.production",
          encryptedFiles: [{ file: ".env.production", mountPath: "/app/.env" }],
        },
      }),
    ).toEqual([expect.stringContaining("is environment.encryptedEnvFile too")]);
  });
});

describe("isAtOrInside", () => {
  it("goes by whole path parts", () => {
    expect(isAtOrInside("/app/data/a", "/app/data")).toBe(true);
    expect(isAtOrInside("/app/data", "/app/data")).toBe(true);
    expect(isAtOrInside("/app/database", "/app/data")).toBe(false);
    expect(isAtOrInside("/app", "/app/data")).toBe(false);
    expect(isAtOrInside("/app", "/")).toBe(true);
  });
});
