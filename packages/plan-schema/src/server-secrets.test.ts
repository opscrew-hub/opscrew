// Feature 122: `environment.secrets: server` and its refusals (T12201, FR-12201, FR-12202).
import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { CICD_HOSTS, CICD_PROVIDERS } from "./cicd-hosts";
import { DeployPlanSchema, parseArtifact, serializeArtifact } from "./index";
import { type ServerSecretsFields, secretsOnServer, serverSecretsRefusals } from "./server-secrets";

const FIXTURE = new URL("./__fixtures__/plan.yaml", import.meta.url);

/** The fixture's plan with its deploy job and its deploy secrets on the app's server. */
async function onServer(edit: Record<string, unknown> = {}) {
  const plan = parseArtifact("plan", await readFile(FIXTURE, "utf8"), "plan.yaml");
  return {
    ...plan,
    environment: { deploySource: { from: "main" as const }, runner: "server", secrets: "server" },
    ...edit,
  };
}

/** What the plan schema says at `environment.secrets`. */
function refusals(plan: unknown): string[] {
  const result = DeployPlanSchema.safeParse(plan);
  return result.success
    ? []
    : result.error.issues
        .filter((issue) => issue.path.join(".") === "environment.secrets")
        .map((issue) => issue.message);
}

/** {@link serverSecretsRefusals} itself, for what the schema refuses on its own account too. */
const decided = (plan: unknown) => serverSecretsRefusals(plan as ServerSecretsFields);

describe("environment.secrets: server (122, FR-12201)", () => {
  it("is accepted with the deploy job on the app's server, and kept in the plan's file", async () => {
    const plan = DeployPlanSchema.parse(await onServer());
    expect(plan.environment?.secrets).toBe("server");
    expect(secretsOnServer(plan)).toBe(true);
    expect(parseArtifact("plan", serializeArtifact("plan", plan), "plan.yaml")).toEqual(plan);
  });

  it("is off by default and the other values keep their meaning", async () => {
    const { environment, ...plan } = await onServer();
    expect(secretsOnServer(DeployPlanSchema.parse(plan))).toBe(false);
    for (const secrets of ["environment", "prefixed"]) {
      const parsed = DeployPlanSchema.parse({ ...plan, environment: { ...environment, secrets } });
      expect(secretsOnServer(parsed)).toBe(false);
    }
  });
});

describe("what keeps the deploy secrets at the Git host (122, FR-12202)", () => {
  it.each(["github", "host", "local"])("refuses runner %s", async (runner) => {
    const plan = await onServer();
    const found = refusals({ ...plan, environment: { ...plan.environment, runner } });
    expect(found).toHaveLength(1);
    expect(found[0]).toContain("the deploy job runs on the app's server");
    expect(found[0]).toContain("--runner server --secrets server");
  });

  it("refuses a target that isn't one server, and a Docker Swarm", async () => {
    for (const target of [
      { provider: "localhost" },
      { provider: "portainer", swarm: true },
      { provider: "kubernetes" },
      { provider: "github-pages" },
      { provider: "aws" },
      { provider: "own", swarm: true },
    ]) {
      const found = decided(await onServer({ target }));
      expect(found, target.provider).toHaveLength(1);
      expect(found[0]).toContain("on this target");
      expect(found[0]).toContain("choose a cloud server or your own server");
    }
    const own = { provider: "own", mode: "vps-compose", arch: "amd64", access: "public" };
    expect(refusals(await onServer({ target: { ...own, swarm: true } }))[0]).toContain(
      "on this target",
    );
  });

  it("refuses a Git host OpsCrew installs no server runner for, as its definition says", async () => {
    const plan = await onServer();
    for (const provider of CICD_PROVIDERS) {
      const found = decided({ ...plan, cicd: { ...plan.cicd, provider } });
      if (CICD_HOSTS[provider].serverRunner) {
        expect(found, provider).toEqual([]);
        continue;
      }
      expect(found, provider).toHaveLength(1);
      expect(found[0]).toContain(CICD_HOSTS[provider].platform);
      expect(found[0]).toContain('use cicd.provider "github-actions"');
    }
  });

  it("refuses extra servers", async () => {
    const found = refusals(await onServer({ servers: [{ name: "db" }] }));
    // The schema's own shape of a server isn't the point here.
    const [message] = found.length > 0 ? found : decided(await onServer({ servers: [{}] }));
    expect(message).toContain("extra servers");
    expect(message).toContain("remove servers");
  });

  it("refuses copies on servers OpsCrew creates", async () => {
    const [message] = decided(await onServer({ scaling: { pool: { provider: "hetzner" } } }));
    expect(message).toContain("scaling.pool");
    expect(message).toContain("remove scaling.pool");
  });

  it("refuses encrypted data", async () => {
    const [message] = refusals(
      await onServer({ dataEncryption: { backing: "file", sizeGb: 20 } }),
    );
    expect(message).toContain("its key would be on the disk it encrypts");
    expect(message).toContain("turn the encryption off");
  });

  it("refuses a build value marked secret, by its mark or its name", async () => {
    const plan = await onServer();
    const withVariable = (variable: Record<string, unknown>) => ({
      ...plan,
      app: { ...plan.app, env: [...plan.app.env, { source: "user", ...variable }] },
    });
    for (const variable of [
      { name: "NPM_TOKEN", secret: true, buildSecret: true },
      { name: "VITE_LICENSE", secret: true },
    ]) {
      const [message] = decided(withVariable(variable));
      expect(message, variable.name).toContain(`(${variable.name})`);
      expect(message).toContain("take it out of the build");
    }
    // A public build value may stay at the host: the image shows it anyway (FR-12206).
    expect(refusals(withVariable({ name: "VITE_TITLE", secret: false }))).toEqual([]);
  });

  it("refuses a preview environment", async () => {
    const plan = await onServer();
    const previews = { cap: 3, lifetimeDays: 7, domain: "example-previews.com" };
    const [message] = decided({ ...plan, environment: { ...plan.environment, previews } });
    expect(message).toContain("preview environment");
    expect(message).toContain("remove environment.secrets");
  });

  it("refuses an environment promoted from another one", async () => {
    const plan = await onServer();
    const environment = {
      ...plan.environment,
      name: "staging",
      deploySource: { from: "promote", source: "prod" },
    };
    const app = { ...plan.app, name: `${plan.app.name}-staging` };
    const [message] = refusals({ ...plan, app, environment });
    expect(message).toContain("promoted from another one (prod)");
    expect(message).toContain("--from main");
  });
});
