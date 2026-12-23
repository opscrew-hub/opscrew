import { fakeFetch, fakeSecret } from "@opscrew/core/testing";
import { describe, expect, it } from "vitest";
import { createTestPhaseDeps } from "../testing";
import { runInitChecks } from "./checks";

function gitRunner(remoteUrl: string) {
  return {
    async run(command: string, args: readonly string[]) {
      if (command.includes("git")) {
        if (args.includes("--is-inside-work-tree")) {
          return { exitCode: 0, stdout: "true\n", stderr: "" };
        }
        if (args.includes("get-url")) {
          return { exitCode: 0, stdout: `${remoteUrl}\n`, stderr: "" };
        }
      }
      return { exitCode: 1, stdout: "", stderr: "" };
    },
  };
}

const services = { which: (name: string) => (name === "git" ? "/usr/bin/git" : undefined) };

/** The PAT scopes the token's fix lists (spec FR-5903). */
const SCOPES = [
  "Code (Read & write)",
  "Build (Read & execute)",
  "Variable Groups (Read, create & manage)",
  "Secure Files (Read, create & manage)",
  "Environment (Read & manage)",
  "Pipeline Resources (Use & manage)",
  "Project and Team (Read & write)",
];

describe("opscrew init Azure DevOps detection (059)", () => {
  it("reports Azure DevOps Services with its organisation, project and repository for every remote form", async () => {
    for (const remote of [
      "https://dev.azure.com/acme/Shop/_git/web",
      "https://acme@dev.azure.com/acme/Shop/_git/web",
      "https://acme.visualstudio.com/Shop/_git/web",
      "https://acme.visualstudio.com/DefaultCollection/Shop/_git/web",
      "git@ssh.dev.azure.com:v3/acme/Shop/web",
    ]) {
      const deps = await createTestPhaseDeps({ env: {}, runner: gitRunner(remote) });
      const checks = await runInitChecks(deps, { offline: true, services });
      expect(
        checks.find((c) => c.id === "repository"),
        remote,
      ).toMatchObject({
        title: "Azure DevOps repository",
        status: "pass",
        message:
          "origin is dev.azure.com/acme/Shop/web (Azure DevOps Services: organisation acme, project Shop, repository web).",
      });
      expect(checks.find((c) => c.id === "github")).toBeUndefined();
    }
  });

  it("reports Azure DevOps Server with its collection, tfs/ kept, and checks the token there", async () => {
    const token = fakeSecret("azure-devops-token", "init-azure-server");
    const { fetch, calls } = fakeFetch(
      {
        "GET /_apis/connectionData": {
          body: { authenticatedUser: { id: "u1", providerDisplayName: "Alice" } },
        },
      },
      { base: "https://tfs.corp.example/tfs/DefaultCollection" },
    );
    const deps = await createTestPhaseDeps({
      env: { AZURE_DEVOPS_TOKEN: token, AZURE_DEVOPS_HOST: "tfs.corp.example" },
      runner: gitRunner("https://tfs.corp.example/tfs/DefaultCollection/Shop/_git/web"),
      fetch,
    });
    const checks = await runInitChecks(deps, { services });
    expect(checks.find((c) => c.id === "repository")).toMatchObject({
      status: "pass",
      message:
        "origin is tfs.corp.example/tfs/DefaultCollection/Shop/web (Azure DevOps Server: collection tfs/DefaultCollection, project Shop, repository web).",
    });
    expect(checks.find((c) => c.id === "git-platform:azure-devops")).toMatchObject({
      title: "Azure DevOps token",
      status: "pass",
      message:
        "Azure DevOps token works on tfs.corp.example/tfs/DefaultCollection (signed in as Alice).",
    });
    expect(calls[0]?.url).toContain(
      "https://tfs.corp.example/tfs/DefaultCollection/_apis/connectionData",
    );
  });

  it("asks for AZURE_DEVOPS_HOST before it uses the token on a server, and sends nothing", async () => {
    const token = fakeSecret("azure-devops-token", "init-azure-unnamed");
    const { fetch, calls } = fakeFetch({});
    const deps = await createTestPhaseDeps({
      env: { AZURE_DEVOPS_TOKEN: token },
      runner: gitRunner("https://tfs.corp.example/tfs/DefaultCollection/Shop/_git/web"),
      fetch,
    });
    const checks = await runInitChecks(deps, { services });
    const check = checks.find((c) => c.id === "git-platform:azure-devops");
    expect(check).toMatchObject({
      status: "fail",
      message: expect.stringContaining("nothing says that it is for tfs.corp.example"),
      fix: expect.stringContaining("set AZURE_DEVOPS_HOST=tfs.corp.example"),
    });
    expect(calls).toEqual([]);
    expect(JSON.stringify(checks)).not.toContain(token);
  });

  it("passes with a PAT the organisation accepts (US1 scenario 1)", async () => {
    const token = fakeSecret("azure-devops-token", "init-azure");
    const { fetch, calls } = fakeFetch(
      {
        "GET /_apis/connectionData": {
          body: { authenticatedUser: { id: "u1", providerDisplayName: "Alice" } },
        },
      },
      { base: "https://dev.azure.com/acme" },
    );
    const deps = await createTestPhaseDeps({
      env: { AZURE_DEVOPS_TOKEN: token },
      runner: gitRunner("https://dev.azure.com/acme/Shop/_git/web"),
      fetch,
    });
    const checks = await runInitChecks(deps, { services });
    expect(checks.find((c) => c.id === "git-platform:azure-devops")).toMatchObject({
      status: "pass",
      message: "Azure DevOps token works on dev.azure.com/acme (signed in as Alice).",
    });
    expect(calls.map((c) => c.url.split("?")[0])).toEqual([
      "https://dev.azure.com/acme/_apis/connectionData",
    ]);
  });

  it("fails without AZURE_DEVOPS_TOKEN, naming it, an organisation-scoped short-lived PAT and its scopes (US1 scenario 3)", async () => {
    const deps = await createTestPhaseDeps({
      env: {},
      runner: gitRunner("https://dev.azure.com/acme/Shop/_git/web"),
    });
    const checks = await runInitChecks(deps, { offline: true, services });
    const check = checks.find((c) => c.id === "git-platform:azure-devops");
    expect(check).toMatchObject({
      status: "fail",
      message: expect.stringContaining("No Azure DevOps token found (AZURE_DEVOPS_TOKEN)"),
    });
    expect(check?.fix).toContain("AZURE_DEVOPS_TOKEN");
    expect(check?.fix).toContain("organisation-scoped personal access token");
    expect(check?.fix).toContain("short lifetime");
    for (const scope of SCOPES) expect(check?.fix).toContain(scope);
  });

  it("fails for a refused or expired PAT, says it may have expired, and never shows it (US1 scenario 4)", async () => {
    for (const reply of [{ status: 401 }, { status: 203, text: "<html>Sign in</html>" }]) {
      const token = fakeSecret("azure-devops-token", `init-azure-refused-${reply.status}`);
      const { fetch } = fakeFetch(
        { "GET /_apis/connectionData": reply },
        { base: "https://dev.azure.com/acme" },
      );
      const deps = await createTestPhaseDeps({
        env: { AZURE_DEVOPS_TOKEN: token },
        runner: gitRunner("https://dev.azure.com/acme/Shop/_git/web"),
        fetch,
      });
      const checks = await runInitChecks(deps, { services });
      const check = checks.find((c) => c.id === "git-platform:azure-devops");
      expect(check).toMatchObject({ status: "fail" });
      expect(check?.message).toContain("Azure DevOps refused the token in AZURE_DEVOPS_TOKEN");
      expect(check?.message).toContain("it may have expired");
      for (const scope of SCOPES) expect(check?.fix).toContain(scope);
      expect(JSON.stringify(checks)).not.toContain(token);
    }
  });
});
