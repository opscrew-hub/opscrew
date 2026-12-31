import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { testKubernetesPlan, testPlan } from "@opscrew/agents/testing";
import { isBcryptHash, resolveProjectPaths } from "@opscrew/core";
import { fakeSecret } from "@opscrew/core/testing";
import { readArtifact } from "@opscrew/plan-schema";
import { afterEach, describe, expect, it } from "vitest";
import { inEnvironment, planFile, withEnvironments } from "../ui/__fixtures__/environments";
import { projectContext, run, ScriptedPrompts, type TempProject } from "../ui/__fixtures__/harness";

describe("opscrew env set protection flags (055)", () => {
  const projects: TempProject[] = [];

  async function makeProject() {
    const prod = testPlan({ deployed: true, domain: "example.com" });
    const project = await withEnvironments({ staging: inEnvironment(prod, "staging") }, prod);
    projects.push(project);
    return project;
  }

  afterEach(async () => {
    for (const project of projects.splice(0)) {
      await project.cleanup();
    }
  });

  it("prompts twice, stores hash only in private generated_values.json (never plan.yaml), and warns about callbacks", async () => {
    const project = await makeProject();
    const secretPassword = fakeSecret("generic-password", "env-basic-auth");
    const prompts = new ScriptedPrompts([secretPassword, secretPassword]);
    const ctx = projectContext(project, { interactive: true, services: { prompts } });

    const code = await run(
      ctx,
      "env",
      "set",
      "staging",
      "--basic-auth",
      "reviewer",
      "--realm",
      "Staging",
    );
    expect(code, ctx.errors).toBe(0);
    expect(ctx.output).toContain('HTTP Basic Auth is enabled on staging for "reviewer"');
    expect(ctx.output).toContain("OPSCREW_BASIC_AUTH");
    expect(ctx.output).toContain("webhooks, OAuth callbacks");
    expect(ctx.output).not.toContain(secretPassword);
    expect(ctx.errors).not.toContain(secretPassword);
    expect(ctx.output).not.toContain("$2b$");

    const file = planFile(project.root, "staging");
    const raw = await readFile(file, "utf8");
    expect(raw).not.toContain(secretPassword);
    expect(raw).not.toContain("$2b$");
    expect(raw).not.toContain("passwordHash");

    const plan = await readArtifact("plan", file);
    expect(plan.security.basicAuth).toEqual({ username: "reviewer", realm: "Staging" });

    // Bcrypt hash lives only in OpsCrew's private generated_values.json.
    const paths = resolveProjectPaths(project.root, {
      env: project.env,
      environment: "staging",
    });
    const generated = JSON.parse(
      await readFile(join(paths.projectHomeDir, "generated_values.json"), "utf8"),
    ) as { basicAuth?: string };
    expect(generated.basicAuth?.startsWith("reviewer:")).toBe(true);
    const hash = generated.basicAuth?.slice("reviewer:".length) ?? "";
    expect(isBcryptHash(hash)).toBe(true);

    // Clearing Basic Auth removes both plan.yaml setting and local hash.
    const clearCtx = projectContext(project);
    const clearCode = await run(clearCtx, "env", "set", "staging", "--no-basic-auth");
    expect(clearCode, clearCtx.errors).toBe(0);
    const cleared = await readArtifact("plan", file);
    expect(cleared.security.basicAuth).toBeUndefined();
    const clearedGenerated = JSON.parse(
      await readFile(join(paths.projectHomeDir, "generated_values.json"), "utf8"),
    ) as { basicAuth?: string };
    expect(clearedGenerated.basicAuth).toBeUndefined();
  });

  it("refuses mismatched password confirmation without changing anything", async () => {
    const project = await makeProject();
    const first = fakeSecret("generic-password", "env-basic-auth-1");
    const second = fakeSecret("generic-password", "env-basic-auth-2");
    const prompts = new ScriptedPrompts([first, second]);
    const ctx = projectContext(project, { interactive: true, services: { prompts } });

    const code = await run(ctx, "env", "set", "staging", "--basic-auth", "reviewer");
    expect(code).toBe(2);
    expect(ctx.errors).toContain("did not match");
    expect(ctx.errors).not.toContain(first);
    expect(ctx.errors).not.toContain(second);
  });

  it("refuses --basic-auth in non-interactive mode without --basic-auth-stdin", async () => {
    const project = await makeProject();
    const ctx = projectContext(project, { interactive: false });
    const code = await run(ctx, "env", "set", "staging", "--basic-auth", "reviewer");
    expect(code).toBe(2);
    expect(ctx.errors).toContain("--basic-auth-stdin");
  });

  it("refuses Cloudflare Access for an app in a Kubernetes cluster, and says what to do (#761)", async () => {
    const plan = testKubernetesPlan({
      domain: "example.com",
      dnsProvider: "cloudflare",
      tunnel: "cloudflare",
    });
    const project = await withEnvironments({}, plan);
    projects.push(project);
    const file = planFile(project.root, "prod");
    const before = await readFile(file, "utf8");
    const ctx = projectContext(project);
    const code = await run(ctx, "env", "set", "prod", "--access-email", "alice@example.com");
    expect(code).toBe(2);
    expect(ctx.errors).toContain(
      "security.cloudflareAccess is not supported on Kubernetes targets",
    );
    expect(ctx.errors).toContain("or deploy the app on a server target. Nothing was changed.");
    expect(await readFile(file, "utf8")).toBe(before);
  });

  it("sets and clears Cloudflare Access allowedEmails via --access-email and --no-access", async () => {
    const project = await makeProject();
    const ctx = projectContext(project);
    // Proxied server requires httpAllowedFrom: "edge" for Cloudflare Access; test with a plan that uses edge firewall.
    const file = planFile(project.root, "staging");
    const before = await readFile(file, "utf8");
    const updated = before.replace("httpAllowedFrom: any", "httpAllowedFrom: edge");
    if (updated !== before) {
      const { writeFile } = await import("node:fs/promises");
      await writeFile(file, updated, "utf8");
    }
    const code = await run(
      ctx,
      "env",
      "set",
      "staging",
      "--access-email",
      "alice@example.com,bob@example.com",
    );
    expect(code, ctx.errors).toBe(0);
    expect(ctx.output).toContain("Cloudflare Access is enabled on staging");
    expect(ctx.output).toContain("webhooks, OAuth callbacks");

    const plan = await readArtifact("plan", file);
    expect(plan.security.cloudflareAccess).toEqual({
      allowedEmails: ["alice@example.com", "bob@example.com"],
    });

    const clearCtx = projectContext(project);
    const clearCode = await run(clearCtx, "env", "set", "staging", "--no-access");
    expect(clearCode, clearCtx.errors).toBe(0);
    const cleared = await readArtifact("plan", file);
    expect(cleared.security.cloudflareAccess).toBeUndefined();
  });
});
