import { OpsCrewError } from "@opscrew/core";
import { describe, expect, it } from "vitest";
import { apiBase, parseAzureDevOpsRemote } from "./remote";

const services = (owner: string, repo: string) => ({
  host: "dev.azure.com",
  owner,
  repo,
  fullPath: `${owner}/${repo}`,
});

describe("parseAzureDevOpsRemote", () => {
  it("reads every Services form of spec US1 scenario 1 as dev.azure.com, acme/Shop, web", () => {
    for (const url of [
      "https://dev.azure.com/acme/Shop/_git/web",
      "https://acme@dev.azure.com/acme/Shop/_git/web",
      "https://acme.visualstudio.com/Shop/_git/web",
      "https://acme.visualstudio.com/DefaultCollection/Shop/_git/web",
      "git@ssh.dev.azure.com:v3/acme/Shop/web",
      "acme@vs-ssh.visualstudio.com:v3/acme/Shop/web",
      "ssh://git@ssh.dev.azure.com/v3/acme/Shop/web",
      " https://dev.azure.com/acme/Shop/_git/web/ ",
    ]) {
      expect(parseAzureDevOpsRemote(url), url).toEqual(services("acme/Shop", "web"));
    }
  });

  it("reads Server remotes of spec US1 scenario 2, keeping a tfs/ prefix in the owner (D11)", () => {
    expect(
      parseAzureDevOpsRemote("https://tfs.corp.example/DefaultCollection/Shop/_git/web"),
    ).toEqual({
      host: "tfs.corp.example",
      owner: "DefaultCollection/Shop",
      repo: "web",
      fullPath: "DefaultCollection/Shop/web",
    });
    expect(
      parseAzureDevOpsRemote("https://tfs.corp.example/tfs/DefaultCollection/Shop/_git/web"),
    ).toEqual({
      host: "tfs.corp.example",
      owner: "tfs/DefaultCollection/Shop",
      repo: "web",
      fullPath: "tfs/DefaultCollection/Shop/web",
    });
  });

  it("keeps an HTTPS port, drops an SSH port (D13), and lower-cases the host", () => {
    expect(parseAzureDevOpsRemote("https://TFS.corp.example:8443/Coll/Shop/_git/web")?.host).toBe(
      "tfs.corp.example:8443",
    );
    expect(parseAzureDevOpsRemote("ssh://tfs.corp.example:22/Coll/Shop/_git/web")).toEqual({
      host: "tfs.corp.example",
      owner: "Coll/Shop",
      repo: "web",
      fullPath: "Coll/Shop/web",
    });
    expect(parseAzureDevOpsRemote("ssh://tfs.corp.example:22/tfs/Coll/Shop/_git/web")?.owner).toBe(
      "tfs/Coll/Shop",
    );
  });

  it("keeps spaces in project names", () => {
    expect(parseAzureDevOpsRemote("https://dev.azure.com/acme/My%20Shop/_git/web")).toEqual(
      services("acme/My Shop", "web"),
    );
    expect(parseAzureDevOpsRemote("git@ssh.dev.azure.com:v3/acme/My%20Shop/web")).toEqual(
      services("acme/My Shop", "web"),
    );
    expect(parseAzureDevOpsRemote("https://tfs.corp.example/Coll/My%20Shop/_git/web")?.owner).toBe(
      "Coll/My Shop",
    );
  });

  it("keeps spaces and letters outside ASCII in repository names, whatever the escapes' case", () => {
    for (const url of [
      "https://acme@dev.azure.com/acme/My%20Project/_git/Caf%C3%A9%20Shop",
      "https://acme.visualstudio.com/My%20Project/_git/Caf%c3%a9%20Shop",
      "git@ssh.dev.azure.com:v3/acme/My%20Project/Caf%c3%a9%20Shop",
      "ssh://git@ssh.dev.azure.com/v3/acme/My%20Project/Caf%C3%A9%20Shop",
    ]) {
      expect(parseAzureDevOpsRemote(url), url).toEqual(
        services("acme/My Project", "Caf\u00e9 Shop"),
      );
    }
  });

  it("is undefined when an escape hides a slash, which would name another project", () => {
    for (const hidden of ["%2F", "%2f"]) {
      for (const url of [
        `https://dev.azure.com/acme/My${hidden}Project/_git/web`,
        `https://dev.azure.com/acme/Shop/_git/we${hidden}b`,
        `git@ssh.dev.azure.com:v3/acme/Shop/we${hidden}b`,
        `https://tfs.corp.example/Coll${hidden}x/Shop/_git/web`,
      ]) {
        expect(parseAzureDevOpsRemote(url), url).toBeUndefined();
      }
    }
  });

  it("is undefined for a name that is only dots, which would leave the project in an API path", () => {
    for (const dots of [".", "..", "%2e", "%2e%2e", "%2E."]) {
      for (const path of [`${dots}/Shop/web`, `acme/${dots}/web`, `acme/Shop/${dots}`]) {
        const url = `git@ssh.dev.azure.com:v3/${path}`;
        expect(parseAzureDevOpsRemote(url), url).toBeUndefined();
      }
    }
  });

  it("reads the short /_git/{project} form as the repository named like its project", () => {
    expect(parseAzureDevOpsRemote("https://dev.azure.com/acme/_git/Shop")).toEqual(
      services("acme/Shop", "Shop"),
    );
    expect(parseAzureDevOpsRemote("https://acme.visualstudio.com/_git/Shop")).toEqual(
      services("acme/Shop", "Shop"),
    );
    expect(
      parseAzureDevOpsRemote("https://acme.visualstudio.com/DefaultCollection/_git/Shop"),
    ).toEqual(services("acme/Shop", "Shop"));
    expect(parseAzureDevOpsRemote("https://tfs.corp.example/Coll/_git/Shop")?.fullPath).toBe(
      "Coll/Shop/Shop",
    );
    expect(parseAzureDevOpsRemote("https://tfs.corp.example/tfs/Coll/_git/Shop")?.fullPath).toBe(
      "tfs/Coll/Shop/Shop",
    );
  });

  it("is undefined for GitHub, GitLab and hosts without an Azure Repos path", () => {
    for (const url of [
      "https://github.com/acme/shop.git",
      "git@github.com:acme/shop.git",
      "https://gitlab.com/acme/sub/shop.git",
      "git@gitlab.com:acme/shop.git",
      "https://git.corp.example/acme/shop.git",
      "https://dev.azure.com/acme/Shop",
      "https://dev.azure.com/acme/Shop/_git",
      "https://dev.azure.com/_git/web",
      "https://dev.azure.com/a/b/c/_git/web",
      "git@ssh.dev.azure.com:v3/acme/web",
      "git@corp.example:v3/acme/Shop/web",
      "not a url",
    ]) {
      expect(parseAzureDevOpsRemote(url), url).toBeUndefined();
    }
  });

  it("refuses a Server remote over http:// (D13), since the token would cross in clear text", () => {
    let error: unknown;
    try {
      parseAzureDevOpsRemote("http://tfs.corp.example:8080/tfs/DefaultCollection/Shop/_git/web");
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(OpsCrewError);
    expect((error as OpsCrewError).code).toBe("INVALID_INPUT");
    expect((error as OpsCrewError).message).toContain("http://");
    expect((error as OpsCrewError).hint).toContain("https://");
    // Services is always served over HTTPS, so its API base needs no refusal.
    expect(parseAzureDevOpsRemote("http://dev.azure.com/acme/Shop/_git/web")).toEqual(
      services("acme/Shop", "web"),
    );
  });
});

describe("apiBase (D11)", () => {
  it("is the organisation on Services and the collection path on Server, each segment encoded", () => {
    expect(apiBase(services("acme/My Shop", "web"))).toBe("https://dev.azure.com/acme");
    const server = parseAzureDevOpsRemote(
      "https://tfs.corp.example/tfs/Default Coll/Shop/_git/web",
    );
    if (!server) throw new Error("expected a Server remote");
    expect(apiBase(server)).toBe("https://tfs.corp.example/tfs/Default%20Coll");
    const plain = parseAzureDevOpsRemote("https://tfs.corp.example:8443/Coll/Shop/_git/web");
    if (!plain) throw new Error("expected a Server remote");
    expect(apiBase(plain)).toBe("https://tfs.corp.example:8443/Coll");
  });
});
