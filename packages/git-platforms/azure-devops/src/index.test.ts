import type { CommandRunner, GitPlatformRemote } from "@opscrew/contracts";
import { fakeSecret, fakeToken } from "@opscrew/core/testing";
import { describe, expect, it } from "vitest";
import { fakeAzureDevOps } from "./__fixtures__/fake-azure-devops";
import { AZURE_DEVOPS_TOKEN_SCOPES, AzureDevOpsClient, definition } from "./index";
import { parseAzureDevOpsRemote } from "./remote";

const token = fakeSecret("azure-devops-token", "azure-definition-test");
const remoteOf = (url: string): GitPlatformRemote => {
  const remote = parseAzureDevOpsRemote(url);
  if (!remote) throw new Error(`expected an Azure DevOps remote: ${url}`);
  return remote;
};
const services = remoteOf("https://dev.azure.com/acme/Shop/_git/Web");
const server = remoteOf("https://tfs.corp.example/tfs/DefaultCollection/Shop/_git/web");
/** A runner that fails the test if anything calls it: the token never comes from a CLI. */
const noRunner: CommandRunner = {
  run: async () => {
    throw new Error("no CLI should run");
  },
};

describe("the Azure DevOps definition", () => {
  it("has FR-5901's fields, AZURE_DEVOPS_TOKEN alone and no CLI", () => {
    expect(definition).toMatchObject({
      contractVersion: 1,
      id: "azure-devops",
      displayName: "Azure DevOps",
      defaultHost: "dev.azure.com",
      cicdProvider: "azure-pipelines",
      registryId: "acr",
    });
    expect(definition.credentials.envVars).toEqual(["AZURE_DEVOPS_TOKEN"]);
    expect(definition.credentials.cliCommand).toBeUndefined();
    expect(definition.parseRemote).toBe(parseAzureDevOpsRemote);
  });

  it("has a /g token rule that finds a fake PAT, and a sample it matches once", () => {
    const [rule] = definition.credentials.tokenRules;
    if (!rule) throw new Error("expected a token rule");
    expect(rule).toMatchObject({ id: "azure-devops-token", severity: "critical" });
    expect(rule.pattern.flags).toContain("g");
    expect([...`AZURE_DEVOPS_TOKEN=${token}\n`.matchAll(rule.pattern)].map((m) => m[0])).toEqual([
      token,
    ]);
    expect([...`token: ${fakeToken(rule.sample)}`.matchAll(rule.pattern)]).toHaveLength(1);
  });

  it("says pull request and pipeline, and its token hint names every scope and a short-lived PAT", () => {
    expect(definition.texts.changeRequestNoun).toBe("pull request");
    expect(definition.texts.pipelineNoun).toBe("pipeline");
    expect(definition.texts.remoteFixHint).toContain("dev.azure.com/<organisation>/<project>");
    const hint = definition.texts.tokenFixHint;
    expect(hint).toContain("AZURE_DEVOPS_TOKEN");
    expect(hint).toContain("organisation-scoped");
    expect(hint).toContain("short lifetime");
    for (const scope of AZURE_DEVOPS_TOKEN_SCOPES) expect(hint).toContain(scope);
    expect(AZURE_DEVOPS_TOKEN_SCOPES).toHaveLength(7);
  });

  it("names the image <registryHost>/<repository slug>[-<key>] in lower case (FR-5915)", () => {
    const image = definition.containerImage;
    // The repository's slug, as in its group, secure file and environment names.
    const myWeb = remoteOf("https://dev.azure.com/acme/Shop/_git/My%20Web");
    expect(image(myWeb, "docs", "acmeshop.azurecr.io")).toBe("acmeshop.azurecr.io/my-web-docs");
    expect(image(myWeb, undefined, "acmeshop.azurecr.io")).toBe("acmeshop.azurecr.io/my-web");
    expect(image(services, undefined, "acmeshop.azurecr.io")).toBe("acmeshop.azurecr.io/web");
    expect(image(services, "Admin", "acmeshop.azurecr.io/team")).toBe(
      "acmeshop.azurecr.io/team/web-admin",
    );
    expect(image(server, undefined, "ghcr.io/acme")).toBe("ghcr.io/acme/web");
    expect(image(services, undefined, "docker.io/acme")).toBe("docker.io/acme/web");
    // Without a registry host (only the contract's tests call it so): <host>/<fullPath>.
    expect(image(services)).toBe("dev.azure.com/acme/shop/web");
    expect(image(services, "Admin")).toBe("dev.azure.com/acme/shop/web-admin");
  });

  it("reads the token from AZURE_DEVOPS_TOKEN alone, never from a CLI", async () => {
    expect(await definition.resolveToken({ AZURE_DEVOPS_TOKEN: ` ${token} ` }, noRunner)).toBe(
      token,
    );
    expect(await definition.resolveToken({ AZURE_DEVOPS_EXT_PAT: token }, noRunner)).toBe(
      undefined,
    );
    expect(await definition.resolveToken({ AZURE_DEVOPS_TOKEN: "  " }, noRunner)).toBe(undefined);
  });

  it("gives AZURE_DEVOPS_TOKEN only for Services and the user's own server", async () => {
    const env = { AZURE_DEVOPS_TOKEN: token };
    for (const url of [
      "https://dev.azure.com/acme/Shop/_git/web",
      "https://acme.visualstudio.com/Shop/_git/web",
      "git@ssh.dev.azure.com:v3/acme/Shop/web",
      "ssh://git@vs-ssh.visualstudio.com/v3/acme/Shop/web",
    ]) {
      expect(await definition.resolveToken(env, noRunner, remoteOf(url).host), url).toBe(token);
    }
    for (const url of [
      "https://tfs.corp.example/tfs/DefaultCollection/Shop/_git/web",
      "https://dev.azure.com.example.org/acme/Shop/_git/web",
      "https://visualstudio.com/acme/Shop/_git/web",
      "https://acmevisualstudio.com/acme/Shop/_git/web",
      "ssh://tfs.corp.example:22/DefaultCollection/Shop/_git/web",
    ]) {
      const { host } = remoteOf(url);
      await expect(definition.resolveToken(env, noRunner, host), url).rejects.toMatchObject({
        code: "CREDENTIALS_MISSING",
        message: expect.not.stringContaining(token),
        hint: expect.stringContaining(`set AZURE_DEVOPS_HOST=${host}`),
      });
      const named = { ...env, AZURE_DEVOPS_HOST: `https://${host}/` };
      expect(await definition.resolveToken(named, noRunner, host), url).toBe(token);
    }
  });

  it("takes a server's https port from AZURE_DEVOPS_HOST for an SSH remote", async () => {
    const env = { AZURE_DEVOPS_TOKEN: token, AZURE_DEVOPS_HOST: "tfs.corp.example:8443" };
    const remote = parseAzureDevOpsRemote(
      "ssh://tfs.corp.example:22/DefaultCollection/Shop/_git/web",
      env,
    );
    expect(remote?.host).toBe("tfs.corp.example:8443");
    expect(await definition.resolveToken(env, noRunner, remote?.host)).toBe(token);
  });
});

describe("the Azure DevOps connector", () => {
  it("builds the client from the remote and passes with the identity", async () => {
    const api = fakeAzureDevOps({ base: "https://dev.azure.com/acme", project: "Shop" });
    const connector = definition.createConnector({ token, remote: services, fetch: api.fetch });
    expect(connector.id).toBe("azure-devops");
    expect(connector.client).toBeInstanceOf(AzureDevOpsClient);
    expect(connector.client?.ensurePipeline).toBeTypeOf("function");
    expect(connector.credentials).toMatchObject({
      envVars: ["AZURE_DEVOPS_TOKEN"],
      scopes: [...AZURE_DEVOPS_TOKEN_SCOPES],
      createUrl: "https://dev.azure.com/acme/_usersSettings/tokens",
    });
    const check = await connector.verifyCredentials();
    expect(check).toEqual({
      ok: true,
      identity: "Ada Lovelace",
      message: "Azure DevOps token works on dev.azure.com/acme (signed in as Ada Lovelace).",
    });
    expect(api.calls.map((c) => c.url)).toEqual([
      "https://dev.azure.com/acme/_apis/connectionData",
    ]);
  });

  it("checks a Server token at its collection's base (D11)", async () => {
    const api = fakeAzureDevOps({
      base: "https://tfs.corp.example/tfs/DefaultCollection",
      project: "Shop",
    });
    const connector = definition.createConnector({ token, remote: server, fetch: api.fetch });
    expect(connector.credentials.createUrl).toBe(
      "https://tfs.corp.example/tfs/DefaultCollection/_usersSettings/tokens",
    );
    expect((await connector.verifyCredentials()).ok).toBe(true);
    expect(api.calls[0]?.url).toBe(
      "https://tfs.corp.example/tfs/DefaultCollection/_apis/connectionData",
    );
  });

  it("fails with the refusal text for a refused token, and never shows it", async () => {
    for (const reply of [{ status: 401 }, { status: 203, text: "<html>Sign in</html>" }]) {
      const api = fakeAzureDevOps({ base: "https://dev.azure.com/acme", project: "Shop" });
      api.reply("GET /_apis/connectionData", reply);
      const connector = definition.createConnector({ token, remote: services, fetch: api.fetch });
      const check = await connector.verifyCredentials();
      expect(check.ok).toBe(false);
      expect(check.message).toContain("Azure DevOps refused the token in AZURE_DEVOPS_TOKEN");
      expect(check.message).toContain("it may have expired");
      expect(check.message).toContain("organisation-scoped personal access token");
      for (const scope of AZURE_DEVOPS_TOKEN_SCOPES) expect(check.message).toContain(scope);
      expect(check.message).not.toContain(token);
    }
  });

  it("says the organisation is needed without a remote, and the variable without a token", async () => {
    const api = fakeAzureDevOps({ base: "https://dev.azure.com/acme", project: "Shop" });
    const noRemote = definition.createConnector({ token, fetch: api.fetch });
    const check = await noRemote.verifyCredentials();
    expect(check.ok).toBe(false);
    expect(check.message).toContain("needs the repository's Azure DevOps organisation");
    expect(api.calls).toEqual([]);

    const noToken = definition.createConnector({
      token: undefined,
      remote: services,
      fetch: api.fetch,
    });
    expect(noToken.client).toBeUndefined();
    const missing = await noToken.verifyCredentials();
    expect(missing.ok).toBe(false);
    expect(missing.message).toContain("No Azure DevOps token: Set AZURE_DEVOPS_TOKEN");
    expect(missing.message).toContain("organisation-scoped");
    expect(api.calls).toEqual([]);
  });
});
