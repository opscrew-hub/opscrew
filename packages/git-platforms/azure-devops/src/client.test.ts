import type { GitPlatformRemote } from "@opscrew/contracts";
import { OpsCrewError } from "@opscrew/core";
import { fakeSecret } from "@opscrew/core/testing";
import { describe, expect, it } from "vitest";
import { fakeAzureDevOps } from "./__fixtures__/fake-azure-devops";
import {
  AZURE_DEVOPS_TOKEN_SCOPES,
  AzureDevOpsClient,
  azurePipelineAccess,
  azureRecoveryKeyAccess,
  azureRepoSlug,
} from "./client";
import { parseAzureDevOpsRemote } from "./remote";

const token = fakeSecret("azure-devops-token", "azure-client-test");
const remoteOf = (url: string): GitPlatformRemote => {
  const remote = parseAzureDevOpsRemote(url);
  if (!remote) throw new Error(`expected an Azure DevOps remote: ${url}`);
  return remote;
};
const remote = remoteOf("https://dev.azure.com/acme/Shop/_git/web");
const MARKER = "Managed by OpsCrew (opscrew-web-production, repository repo-guid); do not edit.";
/** The deploy key's secure file's marker: its own name. */
const FILE_MARKER =
  "Managed by OpsCrew (opscrew-web-production-ssh-key, repository repo-guid); do not edit.";
/**
 * Repository names and their slugs in OpsCrew's resource names; the renderer's test
 * (@opscrew/iac-templates) pins the same examples.
 */
const SLUG_EXAMPLES: Array<[string, string]> = [
  ["web", "web"],
  ["Web", "web"],
  ["My Web", "my-web"],
  ["Shop.API_v2", "shop-api-v2"],
  ["--Ünïcode--App--", "n-code-app"],
];
const ENV = { environment: "production" };
/** The non-secret variable every OpsCrew group holds, since Azure DevOps refuses an empty group. */
const MANAGED = { value: "true", isSecret: false };
/** The Exclusive lock check's type, as Azure DevOps's web page writes it (not on Microsoft Learn). */
const EXCLUSIVE_LOCK = { id: "2ef31ad6-baa0-403a-8b45-2cbc9b4e5563", name: "ExclusiveLock" };
const TASK_CHECK = { id: "fe1de3ee-a436-41b4-bb20-f6eb4cb879a7", name: "Task Check" };
const typeId = (type: unknown) => (type as { id?: string } | undefined)?.id;
const isTask = (type: unknown) => typeId(type) === TASK_CHECK.id;
const isLock = (type: unknown) => typeId(type) === EXCLUSIVE_LOCK.id;
/** An OpenSSH deploy key, built at run time so no key-shaped literal is committed. */
const deployKey = (seed: string) =>
  fakeSecret("private-key-pem", seed).replaceAll("PRIVATE KEY", "OPENSSH PRIVATE KEY");

function setup(options: { remote?: GitPlatformRemote; base?: string; project?: string } = {}) {
  const api = fakeAzureDevOps({
    base: options.base ?? "https://dev.azure.com/acme",
    project: options.project ?? "Shop",
  });
  const client = new AzureDevOpsClient({
    token,
    remote: options.remote ?? remote,
    fetch: api.fetch,
  });
  return { api, client };
}

async function caught(promise: Promise<unknown>): Promise<OpsCrewError> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof OpsCrewError) return error;
    throw error;
  }
  throw new Error("expected the call to fail");
}

describe("a lost connection", () => {
  it("is an error of OpsCrew's that says what may have happened", async () => {
    const client = new AzureDevOpsClient({
      token,
      remote,
      fetch: async () => {
        throw new TypeError(`fetch failed ${token}`);
      },
    });
    const error = await caught(client.setSecret(remote, "OPSCREW_HOST", "x", ENV));
    expect(error.code).toBe("PROVIDER_ERROR");
    expect(error.message).toMatch(/lost the connection .* may or may not have happened/);
    expect(error.hint).toContain("run the command again");
    expect(error.message).not.toContain(token);
  });
});

type Planted = ReturnType<typeof setup>["api"]["state"]["pipelines"][number];
/** What OpsCrew's own pipeline runs, and the deploy file it is registered for. */
const OWN_FILE = { type: "yaml", path: ".azure-pipelines/opscrew-deploy.yml" };
const DEPLOY = { workflowFile: OWN_FILE.path, environment: "production", branch: "main" };

/** The fake's state after `ensurePipeline` for the deploy file on `main`. */
async function provisioned() {
  const world = setup();
  world.api.state.pipelines.push({ id: 7, name: "theirs", folder: "\\", configuration: {} });
  await world.client.ensureEnvironment(remote, "production");
  await world.client.ensurePipeline(remote, {
    workflowFile: ".azure-pipelines/opscrew-deploy.yml",
    environment: "production",
    branch: "main",
  });
  return world;
}

describe("AzureDevOpsClient requests", () => {
  it("sends the PAT as Basic auth, at api-version 7.1, and reads the identity", async () => {
    const { api, client } = setup();
    expect(await client.whoAmI()).toBe("Ada Lovelace");
    const repo = await client.getRepo(remote);
    expect(repo).toEqual({
      id: "repo-guid",
      fullPath: "acme/Shop/web",
      defaultBranch: "main",
      private: true,
      visibility: "private",
      webUrl: "https://dev.azure.com/acme/Shop/_git/web",
    });
    const [identity, read] = api.calls;
    expect(identity?.url).toBe("https://dev.azure.com/acme/_apis/connectionData");
    expect(identity?.headers.Authorization).toBe(
      `Basic ${Buffer.from(`:${token}`).toString("base64")}`,
    );
    expect(read?.url).toBe(
      "https://dev.azure.com/acme/Shop/_apis/git/repositories/web?api-version=7.1",
    );
  });

  it("needs the remote's organisation to check the token", async () => {
    const client = new AzureDevOpsClient({ token, fetch: setup().api.fetch });
    const error = await caught(client.whoAmI());
    expect(error.code).toBe("INVALID_INPUT");
    expect(error.message).toContain("organisation");
  });

  it("encodes every segment of Server URLs, with and without tfs/ and with a space", async () => {
    const server = remoteOf("https://tfs.corp.example/tfs/DefaultCollection/My%20Shop/_git/web");
    const { api, client } = setup({
      remote: server,
      base: "https://tfs.corp.example/tfs/DefaultCollection",
      project: "My Shop",
    });
    await client.getRepo(server);
    expect(api.calls[0]?.url).toBe(
      "https://tfs.corp.example/tfs/DefaultCollection/My%20Shop/_apis/git/repositories/web?api-version=7.1",
    );
    const both = remoteOf("git@ssh.dev.azure.com:v3/acme/My%20Project/Caf%c3%a9%20Shop");
    const spaced = setup({ remote: both, project: "My Project" });
    await spaced.client.getRepo(both).catch(() => undefined);
    expect(spaced.api.calls[0]?.url).toBe(
      "https://dev.azure.com/acme/My%20Project/_apis/git/repositories/Caf%C3%A9%20Shop?api-version=7.1",
    );
    const plain = remoteOf("https://tfs.corp.example/Coll/Shop/_git/web");
    const other = setup({ remote: plain, base: "https://tfs.corp.example/Coll" });
    await other.client.getRepo(plain);
    expect(other.api.calls[0]?.url).toBe(
      "https://tfs.corp.example/Coll/Shop/_apis/git/repositories/web?api-version=7.1",
    );
  });

  it("finds, opens and updates pull requests with refs/heads/ names and the web URL", async () => {
    const { api, client } = setup();
    expect(await client.findOpenChangeRequest(remote, "opscrew/deploy", "main")).toBeUndefined();
    const created = await client.createChangeRequest(remote, {
      title: "Deploy",
      body: "Adds the pipeline.",
      head: "opscrew/deploy",
      base: "main",
    });
    expect(created).toEqual({
      number: created.number,
      url: `https://dev.azure.com/acme/Shop/_git/web/pullrequest/${created.number}`,
      title: "Deploy",
      head: "opscrew/deploy",
      base: "main",
    });
    const post = api.calls.find((c) => c.method === "POST");
    expect(post?.body).toEqual({
      sourceRefName: "refs/heads/opscrew/deploy",
      targetRefName: "refs/heads/main",
      title: "Deploy",
      description: "Adds the pipeline.",
    });
    expect(await client.findOpenChangeRequest(remote, "opscrew/deploy", "main")).toEqual({
      ...created,
      body: "Adds the pipeline.",
    });
    const find = api.calls.at(-2);
    expect(find?.query.get("searchCriteria.status")).toBe("active");
    expect(find?.query.get("searchCriteria.sourceRefName")).toBe("refs/heads/opscrew/deploy");
    const updated = await client.updateChangeRequest(remote, created.number, {
      title: "Deploy v2",
      body: "Again.",
    });
    expect(updated.title).toBe("Deploy v2");
    expect(api.calls.at(-1)?.method).toBe("PATCH");
    expect(api.calls.at(-1)?.body).toEqual({ title: "Deploy v2", description: "Again." });
  });

  it("reads a pull request's whole text, never a list's shortened one, and says when it can't", async () => {
    const { api, client } = setup();
    const body = "a".repeat(1_500);
    const { number } = await client.createChangeRequest(remote, {
      title: "Deploy",
      body,
      head: "opscrew/deploy",
      base: "main",
    });
    expect((await client.findOpenChangeRequest(remote, "opscrew/deploy"))?.body).toBe(body);
    const pull = api.state.pullRequests[0];
    if (pull === undefined) throw new Error("no pull request");
    Object.assign(pull, { description: undefined });
    expect((await client.findOpenChangeRequest(remote, "opscrew/deploy"))?.body).toBe("");
    api.reply(`GET /Shop/_apis/git/repositories/web/pullrequests/${number}`, { status: 404 });
    const unread = await client.findOpenChangeRequest(remote, "opscrew/deploy");
    expect(unread).toMatchObject({ number, title: "Deploy" });
    expect(unread).not.toHaveProperty("body");
  });

  it("uses the preview versions only where plan D2 says", async () => {
    const { api, client } = await provisioned();
    await client.setSecret(remote, "OPSCREW_HOST", "203.0.113.7", ENV);
    await client.setSecret(remote, "OPSCREW_SSH_PRIVATE_KEY", deployKey("versions"), ENV);
    const versions = new Map<string, Set<string | null>>();
    for (const call of api.calls) {
      const family = /_apis\/([a-z]+\/[a-z]+|connectionData)/i.exec(call.path)?.[1] ?? call.path;
      versions.set(family, (versions.get(family) ?? new Set()).add(call.query.get("api-version")));
    }
    expect(Object.fromEntries([...versions].map(([k, v]) => [k, [...v]]))).toEqual({
      "pipelines/environments": ["7.2-preview.1"],
      "build/definitions": ["7.1"],
      "git/repositories": ["7.1"],
      "pipelines/pipelinepermissions": ["7.1-preview.1"],
      "pipelines/checks": ["7.1-preview.1"],
      "distributedtask/variablegroups": ["7.1"],
      "distributedtask/securefiles": ["7.2-preview.1"],
      "/Shop/_apis/pipelines": ["7.1"],
    });
  });
});

describe("AzureDevOpsClient refusals", () => {
  const refusedText = "the token in AZURE_DEVOPS_TOKEN";

  it.each([
    ["a 401", { status: 401, body: { message: "Unauthorized" } }],
    ["a 203 sign-in page", { status: 203, text: "<html>Sign in</html>" }],
    ["a 200 that is not JSON", { status: 200, text: "<html>Sign in</html>" }],
  ])("says the token was refused and may have expired on %s, with the scopes", async (_, reply) => {
    const { api, client } = setup();
    api.reply("GET /_apis/connectionData", reply);
    const error = await caught(client.whoAmI());
    expect(error.code).toBe("CREDENTIALS_INVALID");
    expect(error.message).toContain(refusedText);
    expect(error.message).toContain("may have expired");
    for (const scope of AZURE_DEVOPS_TOKEN_SCOPES) expect(error.hint).toContain(scope);
    expect(`${error.message}${error.hint}`).not.toContain(token);
  });

  it("names the operation's scope on a 403", async () => {
    const { api, client } = setup();
    api.reply("GET /Shop/_apis/distributedtask/variablegroups", {
      status: 403,
      body: { message: "Access denied." },
    });
    const error = await caught(client.setSecret(remote, "OPSCREW_HOST", "203.0.113.7", ENV));
    expect(error.code).toBe("CREDENTIALS_INVALID");
    expect(error.message).toContain("find variable group opscrew-web-production");
    expect(error.hint).toContain("Variable Groups (Read, create & manage)");
  });

  it("never puts a secret value into an error", async () => {
    const { api, client } = setup();
    const value = fakeSecret("generic-password", "echoed");
    api.reply("POST /_apis/distributedtask/variablegroups", {
      status: 500,
      body: { message: `Could not save ${value}` },
    });
    const error = await caught(client.setSecret(remote, "OPSCREW_DB_PASSWORD", value, ENV));
    expect(error.code).toBe("PROVIDER_ERROR");
    expect(`${error.message}${error.hint ?? ""}`).not.toContain(value);
  });

  it("refuses runner registration with D6's reason, and lists no runners", async () => {
    const { client } = setup();
    expect(await client.listRunners()).toEqual([]);
    for (const call of [client.createRunnerToken(), client.deleteRunner()]) {
      const error = await caught(call);
      expect(error.code).toBe("PHASE_PRECONDITION");
      expect(error.message).toContain("no short-lived agent registration token");
      expect(error.message).toContain("Microsoft-hosted agents over SSH");
    }
  });
});

describe("restrictPipelineVariables", () => {
  const path = "/Shop/_apis/build/generalsettings";

  it("turns on enforceSettableVar and accepts a reply that shows it", async () => {
    const { api, client } = setup();
    await client.restrictPipelineVariables(remote);
    expect(api.state.settings.enforceSettableVar).toBe(true);
    expect(api.calls[0]?.method).toBe("PATCH");
    expect(api.calls[0]?.body).toEqual({ enforceSettableVar: true });
    expect(api.calls[0]?.query.get("api-version")).toBe("7.1");
  });

  it("stops with PROVIDER_ERROR when the reply keeps it off", async () => {
    const { api, client } = setup();
    api.reply(`PATCH ${path}`, { body: { enforceSettableVar: false } });
    const error = await caught(client.restrictPipelineVariables(remote));
    expect(error.code).toBe("PROVIDER_ERROR");
    expect(error.hint).toContain("Limit variables that can be set at queue time");
  });

  it("goes on when a refused change reads back as on (the organisation enforces it)", async () => {
    const { api, client } = setup();
    api.state.settings.enforceSettableVar = true;
    api.reply(`PATCH ${path}`, { status: 403, body: { message: "Denied." } });
    await client.restrictPipelineVariables(remote);
    expect(api.calls.map((c) => c.method)).toEqual(["PATCH", "GET"]);
  });

  it("stops with CREDENTIALS_INVALID naming Project Administrator when a refused change reads off", async () => {
    const { api, client } = setup();
    api.reply(`PATCH ${path}`, { status: 403, body: { message: "Denied." } });
    const error = await caught(client.restrictPipelineVariables(remote));
    expect(error.code).toBe("CREDENTIALS_INVALID");
    expect(error.message).toContain("no deploy secrets were stored");
    expect(error.hint).toContain("Project Administrator");
    expect(error.hint).toContain("Project and Team (Read & write)");
  });
});

describe("environments", () => {
  it("are available on Services without a call, and probed on Server", async () => {
    const { api, client } = setup();
    expect(await client.environmentCapability(remote)).toEqual({
      available: true,
      protectedAvailable: true,
    });
    expect(api.calls).toHaveLength(0);
    const server = remoteOf("https://tfs.corp.example/Coll/Shop/_git/web");
    const old = setup({ remote: server, base: "https://tfs.corp.example/Coll" });
    old.api.reply("GET /Shop/_apis/pipelines/environments", { status: 404 });
    const error = await caught(old.client.environmentCapability(server));
    expect(error.code).toBe("PHASE_PRECONDITION");
    expect(error.message).toContain("no pipeline environments API");
    expect(error.message).toContain(
      "Azure DevOps Server, the release in support since December 2025",
    );
    const current = setup({ remote: server, base: "https://tfs.corp.example/Coll" });
    expect((await current.client.environmentCapability(server)).available).toBe(true);
  });

  it("are created once with OpsCrew's marker, and only marked ones are deleted", async () => {
    const { api, client } = setup();
    await client.ensureEnvironment(remote, "production");
    await client.ensureEnvironment(remote, "production");
    expect(api.state.environments).toEqual([
      { id: expect.any(Number), name: "opscrew-web-production", description: MARKER },
    ]);
    api.state.environments.push({ id: 1, name: "opscrew-web-staging", description: "Ours." });
    const error = await caught(client.deleteEnvironment(remote, "staging"));
    expect(error.code).toBe("PHASE_PRECONDITION");
    expect(api.state.environments).toHaveLength(2);
    await client.deleteEnvironment(remote, "production");
    await client.deleteEnvironment(remote, "gone");
    expect(api.state.environments.map((e) => e.name)).toEqual(["opscrew-web-staging"]);
  });
});

describe("secrets in the variable group", () => {
  it("without an environment, need the repository's group limited first", async () => {
    const { api, client } = setup();
    const error = await caught(client.setSecret(remote, "OPSCREW_RECOVERY_KEY", "value"));
    expect(error.code).toBe("INTERNAL");
    expect(api.state.groups).toEqual([]);
  });

  it("create OpsCrew's group with secret values and the marker", async () => {
    const { api, client } = setup();
    expect(await client.secretExists(remote, "OPSCREW_HOST", ENV)).toBe(false);
    await client.setSecret(remote, "OPSCREW_HOST", "203.0.113.7", ENV);
    expect(await client.secretExists(remote, "OPSCREW_HOST", ENV)).toBe(true);
    const post = api.calls.find((c) => c.method === "POST");
    expect(post?.url).toBe(
      "https://dev.azure.com/acme/_apis/distributedtask/variablegroups?api-version=7.1",
    );
    expect(post?.body).toEqual({
      name: "opscrew-web-production",
      description: MARKER,
      type: "Vsts",
      variables: {
        OPSCREW_MANAGED: MANAGED,
        OPSCREW_HOST: { value: "203.0.113.7", isSecret: true },
      },
      variableGroupProjectReferences: [
        {
          name: "opscrew-web-production",
          description: MARKER,
          projectReference: { id: "project-guid", name: "Shop" },
        },
      ],
    });
  });

  it("keep the first secret on a second setSecret, in a later run too (D16)", async () => {
    const { api, client } = setup();
    const first = fakeSecret("generic-password", "first");
    const second = fakeSecret("generic-password", "second");
    await client.setSecret(remote, "OPSCREW_DB_PASSWORD", first, ENV);
    await client.setSecret(remote, "OPSCREW_HOST", "203.0.113.7", ENV);
    // In the same run the client sends back what it wrote.
    expect(api.calls.at(-1)?.body).toMatchObject({
      variables: {
        OPSCREW_DB_PASSWORD: { value: first, isSecret: true },
        OPSCREW_HOST: { value: "203.0.113.7", isSecret: true },
      },
    });
    // A later run knows no values: it sends the other secrets without theirs.
    const later = new AzureDevOpsClient({ token, remote, fetch: api.fetch });
    await later.setSecret(remote, "OPSCREW_API_KEY", second, ENV);
    const put = api.calls.at(-1);
    expect(put?.method).toBe("PUT");
    expect(put?.body).toMatchObject({
      variables: {
        OPSCREW_DB_PASSWORD: { isSecret: true },
        OPSCREW_HOST: { isSecret: true },
        OPSCREW_API_KEY: { value: second, isSecret: true },
      },
    });
    expect(JSON.stringify(put?.body)).not.toContain(first);
    expect(api.state.groups[0]?.variables).toEqual({
      OPSCREW_MANAGED: MANAGED,
      OPSCREW_DB_PASSWORD: { value: first, isSecret: true },
      OPSCREW_HOST: { value: "203.0.113.7", isSecret: true },
      OPSCREW_API_KEY: { value: second, isSecret: true },
    });
  });

  it("delete one secret and keep the rest", async () => {
    const { api, client } = setup();
    await client.setSecret(remote, "OPSCREW_HOST", "203.0.113.7", ENV);
    await client.setSecret(remote, "OPSCREW_USER", "deploy-user", ENV);
    await client.deleteSecret(remote, "OPSCREW_HOST", ENV);
    expect(Object.keys(api.state.groups[0]?.variables ?? {})).toEqual([
      "OPSCREW_MANAGED",
      "OPSCREW_USER",
    ]);
    expect(await client.secretExists(remote, "OPSCREW_HOST", ENV)).toBe(false);
    await client.deleteSecret(remote, "OPSCREW_NEVER", ENV);
  });

  it("keep OPSCREW_MANAGED, so deleting the last secret never empties the group", async () => {
    const { api, client } = setup();
    await client.setSecret(remote, "OPSCREW_HOST", "203.0.113.7", ENV);
    await client.deleteSecret(remote, "OPSCREW_HOST", ENV);
    expect(api.state.groups[0]?.variables).toEqual({ OPSCREW_MANAGED: MANAGED });
    expect(await client.secretExists(remote, "OPSCREW_HOST", ENV)).toBe(false);
  });

  it("refuse on any read when the environment's group, environment or key file isn't OpsCrew's", async () => {
    const marked = {
      id: 5,
      name: "opscrew-web-production",
      description: MARKER,
      type: "Vsts",
      variables: { OPSCREW_HOST: { isSecret: true } },
    };
    const theirs = { id: "theirs", name: "opscrew-web-production-ssh-key", content: "x" };
    for (const seed of [
      (api: ReturnType<typeof setup>["api"]) =>
        api.state.environments.push({
          id: 3,
          name: "opscrew-web-production",
          description: "Ours.",
        }),
      (api: ReturnType<typeof setup>["api"]) => {
        api.state.groups.push(structuredClone(marked));
        api.state.secureFiles.push({ ...theirs });
      },
      (api: ReturnType<typeof setup>["api"]) =>
        api.state.groups.push({ ...structuredClone(marked), description: "Ours." }),
    ]) {
      const { api, client } = setup();
      seed(api);
      const error = await caught(client.secretExists(remote, "OPSCREW_HOST", ENV));
      expect(error.code).toBe("PHASE_PRECONDITION");
      expect(api.calls.filter((c) => c.method !== "GET")).toEqual([]);
    }
  });

  it("read back a plain variable of the group, and not a secret one", async () => {
    const { api, client } = setup();
    expect(await client.readVariable(remote, "OPSCREW_AGENT_URL", ENV)).toBeUndefined();
    await client.setSecret(remote, "OPSCREW_HOST", "203.0.113.7", ENV);
    const group = api.state.groups[0];
    if (group === undefined) throw new Error("expected OpsCrew's group");
    group.variables = {
      ...group.variables,
      OPSCREW_AGENT_URL: { value: "wss://a.example.com" },
    };
    expect(await client.readVariable(remote, "OPSCREW_AGENT_URL", ENV)).toBe("wss://a.example.com");
    expect(await client.readVariable(remote, "MISSING", ENV)).toBeUndefined();
    const error = await caught(client.readVariable(remote, "OPSCREW_HOST", ENV));
    expect(error.code).toBe("PHASE_PRECONDITION");
    expect(error.message).toContain("marked secret");
  });

  it("never change an opscrew- group without OpsCrew's marker", async () => {
    const { api, client } = setup();
    api.state.groups.push({
      id: 5,
      name: "opscrew-web-production",
      description: "The team's own.",
      type: "Vsts",
      variables: { THEIRS: { value: "x" } },
    });
    for (const call of [
      client.setSecret(remote, "OPSCREW_HOST", "203.0.113.7", ENV),
      client.deleteSecret(remote, "THEIRS", ENV),
      client.ensurePipeline(remote, {
        workflowFile: ".azure-pipelines/opscrew-deploy.yml",
        environment: "production",
        branch: "main",
      }),
    ]) {
      const error = await caught(call);
      expect(error.code).toBe("PHASE_PRECONDITION");
      expect(error.message).toContain("opscrew-web-production");
    }
    expect(
      api.calls.filter((c) => c.method === "PUT" && c.path.includes("variablegroups")),
    ).toEqual([]);
    expect(api.state.groups[0]?.variables).toEqual({ THEIRS: { value: "x" } });
  });
});

describe("the deploy key's secure file", () => {
  it("is uploaded, marked, found, given the group's pipeline and check, replaced and deleted", async () => {
    const { api, client } = await provisioned();
    const key = deployKey("first");
    await client.setSecret(remote, "OPSCREW_SSH_PRIVATE_KEY", key, ENV);
    expect(api.state.groups[0]?.variables).toEqual({ OPSCREW_MANAGED: MANAGED });
    const [file] = api.state.secureFiles;
    expect(file).toMatchObject({
      name: "opscrew-web-production-ssh-key",
      content: `${key}\n`,
      properties: { description: FILE_MARKER, secret: "OPSCREW_SSH_PRIVATE_KEY" },
    });
    const upload = api.calls.find((c) => c.method === "POST" && c.path.endsWith("securefiles"));
    expect(upload?.headers["Content-Type"]).toBe("application/octet-stream");
    const pipeline = api.state.pipelines.find((p) => p.folder === "\\OpsCrew\\web")?.id;
    expect(api.state.permissions.get(`securefile/${file?.id}`)).toEqual({
      allPipelines: { authorized: false },
      pipelines: [{ id: pipeline, authorized: true }],
    });
    expect(
      api.state.checks.filter(
        (c) => c.resource.type === "securefile" && c.resource.id === file?.id,
      ),
    ).toHaveLength(1);
    expect(await client.secretExists(remote, "OPSCREW_SSH_PRIVATE_KEY", ENV)).toBe(true);
    expect(await client.secretExists(remote, "OPSCREW_HOST", ENV)).toBe(false);

    await client.setSecret(remote, "OPSCREW_SSH_PRIVATE_KEY", deployKey("second"), ENV);
    expect(api.state.secureFiles).toHaveLength(1);
    expect(api.state.secureFiles[0]?.id).not.toBe(file?.id);
    expect(api.state.secureFiles[0]?.content).toContain(deployKey("second"));

    await client.deleteSecret(remote, "OPSCREW_SSH_PRIVATE_KEY", ENV);
    expect(api.state.secureFiles).toEqual([]);
    expect(await client.secretExists(remote, "OPSCREW_SSH_PRIVATE_KEY", ENV)).toBe(false);
  });

  it("is deleted again when marking it fails, so the next run doesn't call it foreign", async () => {
    const { api, client } = await provisioned();
    api.reply("PATCH /Shop/_apis/distributedtask/securefiles/", {
      status: 500,
      body: { message: "Busy." },
    });
    const error = await caught(
      client.setSecret(remote, "OPSCREW_SSH_PRIVATE_KEY", deployKey("unmarked"), ENV),
    );
    expect(error.code).toBe("PROVIDER_ERROR");
    expect(error.message).toContain("mark secure file opscrew-web-production-ssh-key");
    expect(api.state.secureFiles).toEqual([]);
    await client.setSecret(remote, "OPSCREW_SSH_PRIVATE_KEY", deployKey("again"), ENV);
    expect(api.state.secureFiles).toHaveLength(1);
  });

  const FILE = "opscrew-web-production-ssh-key";
  const PATCH_FILE = "PATCH /Shop/_apis/distributedtask/securefiles/";
  const BUSY = { status: 500, body: { message: "Busy." } };
  /** The project with the first key's file, which the pipeline uses. */
  async function withKey() {
    const world = await provisioned();
    await world.client.setSecret(remote, "OPSCREW_SSH_PRIVATE_KEY", deployKey("old"), ENV);
    world.api.calls.length = 0;
    return { ...world, old: structuredClone(world.api.state.secureFiles[0]) };
  }

  it("is swapped: the new file is ready, limited and named before the old one goes", async () => {
    const { api, client, old } = await withKey();
    await client.setSecret(remote, "OPSCREW_SSH_PRIVATE_KEY", deployKey("new"), ENV);
    const [file] = api.state.secureFiles;
    expect(file).toMatchObject({
      name: FILE,
      content: `${deployKey("new")}\n`,
      properties: { description: FILE_MARKER, secret: "OPSCREW_SSH_PRIVATE_KEY" },
    });
    const pipeline = api.state.pipelines.find((p) => p.folder === "\\OpsCrew\\web")?.id;
    expect(api.state.permissions.get(`securefile/${file?.id}`)?.pipelines).toEqual([
      { id: pipeline, authorized: true },
    ]);
    const changes = api.calls
      .filter((c) => c.method !== "GET")
      .map((c) => {
        const which = c.path.includes(String(old?.id)) ? "old" : "new";
        const name = c.query.get("name") ?? (c.body as { name?: string } | undefined)?.name;
        const kind = c.path.includes("securefiles") ? "file" : "access";
        return [c.method, kind, which, kind === "file" ? (name ?? "") : ""].join(" ").trim();
      });
    expect(changes).toEqual([
      `POST file new ${FILE}-next`,
      `PATCH file new ${FILE}-next`,
      "POST access new",
      "PATCH access new",
      `PATCH file old ${FILE}-previous`,
      `PATCH file new ${FILE}`,
      "DELETE file old",
    ]);
  });

  it.each([
    ["the upload", "POST /Shop/_apis/distributedtask/securefiles", [BUSY]],
    ["the marker", PATCH_FILE, [BUSY]],
    ["the branch check", "POST /Shop/_apis/pipelines/checks/configurations", [BUSY]],
    ["the pipeline's access", "PATCH /Shop/_apis/pipelines/pipelinepermissions/", [BUSY]],
    ["the old one's new name", PATCH_FILE, [{ body: {} }, BUSY]],
  ])("keeps the old key's file in use when %s fails", async (_what, key, replies) => {
    const { api, client, old } = await withKey();
    api.reply(key, ...replies);
    await caught(client.setSecret(remote, "OPSCREW_SSH_PRIVATE_KEY", deployKey("new"), ENV));
    expect(api.state.secureFiles.find((f) => f.name === FILE)).toEqual(old);
    // Run again, it replaces it and leaves nothing else.
    await client.setSecret(remote, "OPSCREW_SSH_PRIVATE_KEY", deployKey("new"), ENV);
    expect(api.state.secureFiles.map((f) => [f.name, f.content])).toEqual([
      [FILE, `${deployKey("new")}\n`],
    ]);
  });

  it("gives the old file its name back when the new one can't take it", async () => {
    const { api, client, old } = await withKey();
    const rename = api.fetch;
    let renames = 0;
    const failing = new AzureDevOpsClient({
      token,
      remote,
      fetch: async (input, init) => {
        const named = typeof init?.body === "string" && init.body.includes(`"name":"${FILE}"`);
        if (init?.method === "PATCH" && named && ++renames === 1) api.reply(PATCH_FILE, BUSY);
        return rename(input, init);
      },
    });
    const error = await caught(
      failing.setSecret(remote, "OPSCREW_SSH_PRIVATE_KEY", deployKey("new"), ENV),
    );
    expect(error.message).toContain(`rename secure file ${FILE}-next to ${FILE}`);
    expect(renames).toBe(2);
    expect(api.state.secureFiles).toEqual([old]);
    await client.setSecret(remote, "OPSCREW_SSH_PRIVATE_KEY", deployKey("new"), ENV);
    expect(api.state.secureFiles).toHaveLength(1);
  });

  it("says that no deploy finds a key when neither takes the name, and a second run repairs it", async () => {
    const { api, client } = await withKey();
    const failing = new AzureDevOpsClient({
      token,
      remote,
      fetch: async (input, init) => {
        const named = typeof init?.body === "string" && init.body.includes(`"name":"${FILE}"`);
        if (init?.method === "PATCH" && named) api.reply(PATCH_FILE, BUSY);
        return api.fetch(input, init);
      },
    });
    const error = await caught(
      failing.setSecret(remote, "OPSCREW_SSH_PRIVATE_KEY", deployKey("new"), ENV),
    );
    expect(error.message).toContain("a deploy finds no key");
    expect(error.hint).toContain(`rename ${FILE}-previous to ${FILE} yourself`);
    expect(api.state.secureFiles.map((f) => f.name)).toEqual([`${FILE}-previous`, `${FILE}-next`]);
    await client.setSecret(remote, "OPSCREW_SSH_PRIVATE_KEY", deployKey("new"), ENV);
    expect(api.state.secureFiles.map((f) => [f.name, f.content])).toEqual([
      [FILE, `${deployKey("new")}\n`],
    ]);
  });

  it("gives the old file its name back when the answer to its first rename is lost", async () => {
    const { api, client, old } = await withKey();
    const losing = new AzureDevOpsClient({
      token,
      remote,
      fetch: async (input, init) => {
        const answer = await api.fetch(input, init);
        const lost =
          typeof init?.body === "string" && init.body.includes(`"name":"${FILE}-previous"`);
        if (init?.method === "PATCH" && lost) throw new TypeError("fetch failed");
        return answer;
      },
    });
    const error = await caught(
      losing.setSecret(remote, "OPSCREW_SSH_PRIVATE_KEY", deployKey("new"), ENV),
    );
    expect(error.message).toContain(`rename secure file ${FILE} to ${FILE}-previous`);
    expect(api.state.secureFiles).toEqual([old]);
    await client.setSecret(remote, "OPSCREW_SSH_PRIVATE_KEY", deployKey("new"), ENV);
    expect(api.state.secureFiles.map((f) => f.content)).toEqual([`${deployKey("new")}\n`]);
  });

  it("goes with its secret, and so do the ones a stopped replacement left", async () => {
    const { api, client, old } = await withKey();
    for (const suffix of ["-next", "-previous"]) {
      api.state.secureFiles.push({
        id: `left${suffix}`,
        name: `${FILE}${suffix}`,
        content: "x",
        properties: { ...old?.properties },
      });
    }
    await client.deleteSecret(remote, "OPSCREW_SSH_PRIVATE_KEY", ENV);
    expect(api.state.secureFiles).toEqual([]);
  });

  it("refuses a file of the user's under a name the swap needs, before any change", async () => {
    const { api, client } = await withKey();
    api.state.secureFiles.push({ id: "theirs", name: `${FILE}-next`, content: "x" });
    const error = await caught(
      client.setSecret(remote, "OPSCREW_SSH_PRIVATE_KEY", deployKey("new"), ENV),
    );
    expect(error.code).toBe("PHASE_PRECONDITION");
    expect(error.message).toContain(`${FILE}-next`);
    expect(api.calls.filter((c) => c.method !== "GET")).toEqual([]);
  });

  it("is never replaced when it lacks OpsCrew's marker", async () => {
    const { api, client } = setup();
    api.state.secureFiles.push({
      id: "theirs",
      name: "opscrew-web-production-ssh-key",
      content: "x",
    });
    const error = await caught(
      client.setSecret(remote, "OPSCREW_SSH_PRIVATE_KEY", deployKey("foreign"), ENV),
    );
    expect(error.code).toBe("PHASE_PRECONDITION");
    expect(api.state.secureFiles).toEqual([
      { id: "theirs", name: "opscrew-web-production-ssh-key", content: "x" },
    ]);
  });
});

describe("ensurePipeline", () => {
  it("registers the file, and lets only that pipeline from the branch use each resource", async () => {
    const { api, client } = await provisioned();
    const pipeline = api.state.pipelines.find((p) => p.folder === "\\OpsCrew\\web");
    expect(pipeline).toEqual({
      id: expect.any(Number),
      name: "opscrew-deploy",
      folder: "\\OpsCrew\\web",
      configuration: {
        type: "yaml",
        path: ".azure-pipelines/opscrew-deploy.yml",
        repository: { id: "repo-guid", type: "azureReposGit" },
      },
    });
    const group = api.state.groups[0];
    expect(group).toMatchObject({ name: "opscrew-web-production", description: MARKER });
    // Azure DevOps refuses an empty group: one non-secret variable marks it as OpsCrew's.
    expect(group?.variables).toEqual({ OPSCREW_MANAGED: MANAGED });
    const environment = api.state.environments[0];
    for (const key of [`variablegroup/${group?.id}`, `environment/${environment?.id}`]) {
      expect(api.state.permissions.get(key), key).toEqual({
        allPipelines: { authorized: false },
        pipelines: [{ id: pipeline?.id, authorized: true }],
      });
    }
    // The environment's Exclusive lock comes first, then a Branch control check on each resource.
    expect(api.state.checks.map((c) => [c.resource.type, c.type])).toEqual([
      ["environment", EXCLUSIVE_LOCK],
      ["variablegroup", TASK_CHECK],
      ["environment", TASK_CHECK],
    ]);
    expect(api.state.checks[0]).toMatchObject({
      settings: {},
      timeout: 43200,
      resource: {
        type: "environment",
        id: String(environment?.id),
        name: "opscrew-web-production",
      },
    });
    const branchChecks = api.state.checks.filter((c) => isTask(c.type));
    expect(branchChecks.map((c) => [c.resource.type, c.settings])).toEqual(
      ["variablegroup", "environment"].map((type) => [
        type,
        {
          displayName: "Branch control",
          definitionRef: {
            id: "86b05a0c-73e6-4f7d-b3cf-e38f3b39a75b",
            name: "evaluatebranchProtection",
            version: "0.0.1",
          },
          inputs: {
            allowedBranches: "refs/heads/main",
            ensureProtectionOfBranch: "false",
            allowUnknownStatusBranch: "false",
          },
          retryInterval: 5,
        },
      ]),
    );

    // A second run changes nothing and adds nothing.
    const before = api.calls.length;
    await client.ensurePipeline(remote, {
      workflowFile: ".azure-pipelines/opscrew-deploy.yml",
      environment: "production",
      branch: "main",
    });
    const again = api.calls.slice(before);
    expect(again.filter((c) => c.method === "POST")).toEqual([]);
    expect(api.state.pipelines).toHaveLength(2);
    expect(api.state.checks).toHaveLength(3);
  });

  it("takes another pipeline's access away, and leaves the key file to its re-upload", async () => {
    const { api, client } = setup();
    await client.setSecret(remote, "OPSCREW_HOST", "203.0.113.7", ENV);
    await client.setSecret(remote, "OPSCREW_SSH_PRIVATE_KEY", deployKey("before"), ENV);
    const group = api.state.groups[0];
    const file = api.state.secureFiles[0];
    api.state.permissions.set(`variablegroup/${group?.id}`, {
      allPipelines: { authorized: true },
      pipelines: [{ id: 7, authorized: true }],
    });
    const input = {
      workflowFile: ".azure-pipelines/opscrew-deploy.yml",
      environment: "production",
      branch: "main",
    };
    await client.ensurePipeline(remote, input);
    const pipeline = api.state.pipelines.find((p) => p.name === "opscrew-deploy")?.id;
    expect(api.state.permissions.get(`variablegroup/${group?.id}`)).toEqual({
      allPipelines: { authorized: false },
      pipelines: [
        { id: 7, authorized: false },
        { id: pipeline, authorized: true },
      ],
    });
    // Provision deletes and uploads the key file right after: nothing is set on this one.
    expect(api.calls.filter((c) => c.path.includes(`securefile/${file?.id}`))).toEqual([]);
    expect(api.state.checks.filter((c) => c.resource.id === file?.id)).toEqual([]);
    await client.setSecret(remote, "OPSCREW_SSH_PRIVATE_KEY", deployKey("after"), ENV);
    const uploaded = api.state.secureFiles[0];
    expect(api.state.permissions.get(`securefile/${uploaded?.id}`)).toEqual({
      allPipelines: { authorized: false },
      pipelines: [{ id: pipeline, authorized: true }],
    });
    expect(api.state.checks.filter((c) => c.resource.id === uploaded?.id)).toHaveLength(1);
  });

  it("re-provision on another branch: one Branch control check, for the new branch, on each resource", async () => {
    const { api, client } = await provisioned();
    await client.setSecret(remote, "OPSCREW_SSH_PRIVATE_KEY", deployKey("main"), ENV);
    const before = api.calls.length;
    await client.ensurePipeline(remote, {
      workflowFile: ".azure-pipelines/opscrew-deploy.yml",
      environment: "production",
      branch: "release",
    });
    await client.setSecret(remote, "OPSCREW_SSH_PRIVATE_KEY", deployKey("release"), ENV);
    const ids = {
      variablegroup: String(api.state.groups[0]?.id),
      environment: String(api.state.environments[0]?.id),
      securefile: String(api.state.secureFiles[0]?.id),
    };
    for (const [type, id] of Object.entries(ids)) {
      const allowed = api.state.checks
        .filter((c) => isTask(c.type) && c.resource.type === type && c.resource.id === id)
        .map((c) => (c.settings as { inputs: { allowedBranches: string } }).inputs.allowedBranches);
      expect(allowed, type).toEqual(["refs/heads/release"]);
    }
    expect(api.state.checks.filter((c) => isLock(c.type))).toHaveLength(1);
    // Each resource gets the new check before the old one goes, so none is ever without one.
    const changes = api.calls
      .slice(before)
      .filter((c) => c.path.includes("checks/configurations") && c.method !== "GET")
      .map((c) => c.method);
    expect(changes).toEqual(["POST", "DELETE", "POST", "DELETE", "POST"]);
  });

  it("never reuses or changes an environment OpsCrew didn't create, and changes nothing", async () => {
    const { api, client } = setup();
    api.state.environments.push({
      id: 3,
      name: "opscrew-web-production",
      description: "The team's own.",
    });
    for (const call of [
      client.ensureEnvironment(remote, "production"),
      client.ensurePipeline(remote, {
        workflowFile: ".azure-pipelines/opscrew-deploy.yml",
        environment: "production",
        branch: "main",
      }),
    ]) {
      const error = await caught(call);
      expect(error.code).toBe("PHASE_PRECONDITION");
      expect(error.message).toContain(
        'Azure DevOps already has an environment named "opscrew-web-production"',
      );
      expect(error.message).toContain("would stop your other pipelines from using it");
      expect(error.hint).toContain("Rename yours, or delete it so OpsCrew can create its own");
      expect(error.hint).toContain("opscrew provision");
    }
    expect(api.calls.filter((c) => c.method !== "GET")).toEqual([]);
    expect(api.state.pipelines).toEqual([]);
    expect(api.state.groups).toEqual([]);
    expect(api.state.permissions.size).toBe(0);
    expect(api.state.checks).toEqual([]);
  });

  it("refuses when a permission doesn't hold or a check can't be set", async () => {
    const open = setup();
    open.api.reply("PATCH /Shop/_apis/pipelines/pipelinepermissions/variablegroup", {
      body: { allPipelines: { authorized: true }, pipelines: [] },
    });
    const input = {
      workflowFile: ".azure-pipelines/opscrew-deploy.yml",
      environment: "production",
      branch: "main",
    };
    const error = await caught(open.client.ensurePipeline(remote, input));
    expect(error.code).toBe("PROVIDER_ERROR");
    expect(error.message).toContain("opscrew-web-production");

    const checks = setup();
    checks.api.reply("POST /Shop/_apis/pipelines/checks/configurations", {
      status: 403,
      body: { message: "Denied." },
    });
    const refused = await caught(checks.client.ensurePipeline(remote, input));
    expect(refused.code).toBe("CREDENTIALS_INVALID");
    expect(refused.hint).toContain("Pipeline Resources (Use & manage)");
  });

  it("refuses before any other change when the environment's Exclusive lock can't be set", async () => {
    const input = {
      workflowFile: ".azure-pipelines/opscrew-deploy.yml",
      environment: "production",
      branch: "main",
    };
    for (const reply of [
      { status: 403, body: { message: "Denied." } },
      // A reply that isn't the lock (an Azure DevOps without the check type answers another).
      { body: { id: 9, type: TASK_CHECK, resource: { type: "environment", id: "1" } } },
    ]) {
      const { api, client } = setup();
      await client.ensureEnvironment(remote, "production");
      api.reply("POST /Shop/_apis/pipelines/checks/configurations", reply);
      const error = await caught(client.ensurePipeline(remote, input));
      expect(error.code).toBe(reply.status === 403 ? "CREDENTIALS_INVALID" : "PROVIDER_ERROR");
      expect(error.message).toContain("exclusive lock");
      expect(error.message).toContain("production");
      // No pipeline, no group, no permission and no branch check: nothing else changed.
      expect(api.state.pipelines).toEqual([]);
      expect(api.state.groups).toEqual([]);
      expect(api.state.permissions.size).toBe(0);
      expect(api.calls.filter((c) => c.method !== "GET").map((c) => c.path)).toEqual([
        "/Shop/_apis/pipelines/environments",
        "/Shop/_apis/pipelines/checks/configurations",
      ]);
    }
  });

  it("keeps an Exclusive lock the environment already has", async () => {
    const { api, client } = setup();
    await client.ensureEnvironment(remote, "production");
    const environment = api.state.environments[0];
    api.state.checks.push({
      id: 5,
      type: EXCLUSIVE_LOCK,
      settings: {},
      resource: { type: "environment", id: String(environment?.id) },
    });
    await client.ensurePipeline(remote, {
      workflowFile: ".azure-pipelines/opscrew-deploy.yml",
      environment: "production",
      branch: "main",
    });
    expect(api.state.checks.filter((c) => isLock(c.type))).toHaveLength(1);
  });

  it("puts an enabled check in place of a disabled one, and deletes the disabled one", async () => {
    const { api, client } = await provisioned();
    await client.setSecret(remote, "OPSCREW_SSH_PRIVATE_KEY", deployKey("web"), ENV);
    const before = api.state.checks.map((c) => c.id);
    const kinds = () =>
      api.state.checks
        .map((c) => `${c.resource.type} ${isLock(c.type) ? "lock" : "branch"}`)
        .sort();
    const wanted = kinds();
    expect(wanted).toEqual([
      "environment branch",
      "environment lock",
      "securefile branch",
      "variablegroup branch",
    ]);
    for (const check of api.state.checks) check.isDisabled = true;
    await client.ensurePipeline(remote, {
      workflowFile: ".azure-pipelines/opscrew-deploy.yml",
      environment: "production",
      branch: "main",
    });
    // The key file's check is the exception: every provision replaces the file right after.
    const left = api.state.checks.filter((c) => c.isDisabled);
    expect(left.map((c) => c.resource.type)).toEqual(["securefile"]);
    await client.setSecret(remote, "OPSCREW_SSH_PRIVATE_KEY", deployKey("web-again"), ENV);
    expect(kinds()).toEqual(wanted);
    expect(api.state.checks.some((c) => c.isDisabled)).toBe(false);
    expect(api.state.checks.filter((c) => before.includes(c.id))).toEqual([]);
  });

  it("lets no pipeline open a new key file when the group has no branch check", async () => {
    const { api, client } = await provisioned();
    api.state.checks = api.state.checks.filter((c) => c.resource.type !== "variablegroup");
    await client.setSecret(remote, "OPSCREW_SSH_PRIVATE_KEY", deployKey("web"), ENV);
    const [file] = api.state.secureFiles;
    expect(file).toBeDefined();
    expect(api.state.permissions.get(`securefile/${file?.id}`)).toBeUndefined();
    expect(api.state.checks.filter((c) => c.resource.type === "securefile")).toEqual([]);
  });

  it("takes the enabled branch check's branch for a new key file, not a disabled one's", async () => {
    const { api, client } = await provisioned();
    const group = api.state.checks.find((c) => c.resource.type === "variablegroup");
    if (group === undefined) throw new Error("the group has no check");
    api.state.checks.push({
      ...group,
      id: 9000,
      isDisabled: true,
      settings: { ...(group.settings as object), inputs: { allowedBranches: "refs/heads/other" } },
    });
    await client.setSecret(remote, "OPSCREW_SSH_PRIVATE_KEY", deployKey("web"), ENV);
    const file = api.state.checks.find((c) => c.resource.type === "securefile");
    expect(file?.settings).toMatchObject({ inputs: { allowedBranches: "refs/heads/main" } });
  });

  it("gives each repository of a project its own pipeline, group, environment and key file, both in production", async () => {
    const { api, client } = setup();
    const app = remoteOf("https://dev.azure.com/acme/Shop/_git/app");
    api.state.otherRepos.push({
      ...api.state.repo,
      id: "app-guid",
      name: "app",
      webUrl: "https://dev.azure.com/acme/Shop/_git/app",
    });
    const workflowFile = ".azure-pipelines/opscrew-deploy.yml";
    const input = { workflowFile, environment: "production", branch: "main" };
    const provision = async (r: GitPlatformRemote, seed: string) => {
      await client.ensurePipeline(r, input);
      await client.setSecret(r, "OPSCREW_HOST", `host-${seed}`, ENV);
      await client.setSecret(r, "OPSCREW_SSH_PRIVATE_KEY", deployKey(seed), ENV);
    };
    await provision(remote, "web");
    await provision(app, "app");
    // Both again: each finds its own, and nothing new is registered.
    await provision(remote, "web-again");
    await provision(app, "app-again");
    const ofRepo = (p: { configuration: unknown }) =>
      (p.configuration as { repository: { id: string } }).repository.id;
    expect(api.state.pipelines.map((p) => [p.name, p.folder, ofRepo(p)])).toEqual([
      ["opscrew-deploy", "\\OpsCrew\\web", "repo-guid"],
      ["opscrew-deploy", "\\OpsCrew\\app", "app-guid"],
    ]);
    const [web, other] = api.state.pipelines;
    const byName = <T extends { name: string }>(items: T[], name: string) =>
      items.find((item) => item.name === name);
    expect(api.state.groups.map((g) => [g.name, g.description])).toEqual([
      ["opscrew-web-production", MARKER],
      [
        "opscrew-app-production",
        "Managed by OpsCrew (opscrew-app-production, repository app-guid); do not edit.",
      ],
    ]);
    expect(api.state.environments.map((e) => e.name)).toEqual([
      "opscrew-web-production",
      "opscrew-app-production",
    ]);
    expect(api.state.secureFiles.map((f) => f.name)).toEqual([
      "opscrew-web-production-ssh-key",
      "opscrew-app-production-ssh-key",
    ]);
    expect(byName(api.state.secureFiles, "opscrew-web-production-ssh-key")?.content).toContain(
      deployKey("web-again"),
    );
    expect(byName(api.state.secureFiles, "opscrew-app-production-ssh-key")?.content).toContain(
      deployKey("app-again"),
    );
    // Each repository's resources let only its own pipeline use them.
    for (const [prefix, pipeline] of [
      ["opscrew-web-production", web?.id],
      ["opscrew-app-production", other?.id],
    ] as const) {
      const keys = [
        `variablegroup/${byName(api.state.groups, prefix)?.id}`,
        `environment/${byName(api.state.environments, prefix)?.id}`,
        `securefile/${byName(api.state.secureFiles, `${prefix}-ssh-key`)?.id}`,
      ];
      for (const key of keys) {
        expect(api.state.permissions.get(key), key).toEqual({
          allPipelines: { authorized: false },
          pipelines: [{ id: pipeline, authorized: true }],
        });
      }
    }
    // The lookup names the folder, the repository and its type.
    const lookup = api.calls.find((c) => c.path.endsWith("build/definitions"));
    expect(Object.fromEntries(lookup?.query ?? [])).toEqual({
      name: "opscrew-deploy",
      path: "\\OpsCrew\\web",
      repositoryId: "repo-guid",
      repositoryType: "TfsGit",
      "api-version": "7.1",
    });
    // Each repository's runs start and list its own pipeline.
    await client.triggerPipeline(app, { ref: "main", workflowFile });
    expect(api.calls.at(-1)?.path).toBe(`/Shop/_apis/pipelines/${other?.id}/runs`);
    await client.triggerPipeline(remote, { ref: "main", workflowFile });
    expect(api.calls.at(-1)?.path).toBe(`/Shop/_apis/pipelines/${web?.id}/runs`);
    await client.listPipelineRuns(app, { workflowFile });
    expect(api.calls.at(-1)?.query.get("definitions")).toBe(String(other?.id));
  });

  it("refuses, before any change, a repository whose slug another repository's resources hold", async () => {
    const { api, client } = setup();
    api.state.repo = {
      ...api.state.repo,
      id: "guid-my-web",
      name: "My Web",
      webUrl: "https://dev.azure.com/acme/Shop/_git/My%20Web",
    };
    api.state.otherRepos.push({
      ...api.state.repo,
      id: "guid-my-dash-web",
      name: "My-Web",
      webUrl: "https://dev.azure.com/acme/Shop/_git/My-Web",
    });
    const first = remoteOf("https://dev.azure.com/acme/Shop/_git/My%20Web");
    const second = remoteOf("https://dev.azure.com/acme/Shop/_git/My-Web");
    const input = { workflowFile: ".azure-pipelines/opscrew-deploy.yml", ...ENV, branch: "main" };
    await client.ensurePipeline(first, input);
    await client.setSecret(first, "OPSCREW_SSH_PRIVATE_KEY", deployKey("first"), ENV);
    expect(api.state.groups[0]?.description).toBe(
      "Managed by OpsCrew (opscrew-my-web-production, repository guid-my-web); do not edit.",
    );
    const before = api.calls.length;
    for (const call of [
      () => client.ensurePipeline(second, input),
      () => client.ensureEnvironment(second, "production"),
      () => client.setSecret(second, "OPSCREW_HOST", "203.0.113.9", ENV),
      () => client.setSecret(second, "OPSCREW_SSH_PRIVATE_KEY", deployKey("second"), ENV),
    ]) {
      const error = await caught(call());
      expect(error.code).toBe("PHASE_PRECONDITION");
      expect(error.message).toContain('"My Web"');
      expect(error.message).toContain('"My-Web"');
      expect(error.message).toContain("my-web");
      expect(error.hint).toContain("Rename one of them");
    }
    expect(api.calls.slice(before).filter((c) => c.method !== "GET")).toEqual([]);
    expect(api.state.pipelines).toHaveLength(1);
  });

  it("takes a resource whose marker names no repository for one OpsCrew didn't create", async () => {
    const old = "Managed by OpsCrew (opscrew-web-production); do not edit.";
    const seeds = [
      (api: ReturnType<typeof setup>["api"]) =>
        api.state.environments.push({ id: 3, name: "opscrew-web-production", description: old }),
      (api: ReturnType<typeof setup>["api"]) =>
        api.state.groups.push({
          id: 5,
          name: "opscrew-web-production",
          description: old,
          type: "Vsts",
          variables: {},
        }),
    ];
    for (const seed of seeds) {
      const { api, client } = setup();
      seed(api);
      const error = await caught(
        client.ensurePipeline(remote, {
          workflowFile: ".azure-pipelines/opscrew-deploy.yml",
          ...ENV,
          branch: "main",
        }),
      );
      expect(error.code).toBe("PHASE_PRECONDITION");
      expect(api.calls.filter((c) => c.method !== "GET")).toEqual([]);
    }
  });

  it("names every resource opscrew-<repository slug>-<environment>, and refuses a repository without one", async () => {
    // The same examples as the renderer's test (@opscrew/iac-templates).
    expect(SLUG_EXAMPLES.map(([repo]) => azureRepoSlug(repo))).toEqual(
      SLUG_EXAMPLES.map(([, slug]) => slug),
    );
    const myWeb = remoteOf("https://dev.azure.com/acme/Shop/_git/My%20Web");
    expect(
      azurePipelineAccess({
        remote: myWeb,
        workflowFile: ".azure-pipelines/opscrew-deploy-docs-staging.yml",
        environment: "docs-staging",
        branch: "main",
      }),
    ).toBe(
      "Registers the pipeline .azure-pipelines/opscrew-deploy-docs-staging.yml in the folder \\OpsCrew\\My Web and lets only it, and only from the branch main, use the variable group opscrew-my-web-docs-staging, the deploy key's secure file opscrew-my-web-docs-staging-ssh-key and the environment opscrew-my-web-docs-staging; no other pipeline may use them. The environment runs one deploy or rollback at a time. Storing the deploy key deletes the secure file it replaces, and any opscrew-my-web-docs-staging-ssh-key-next or -previous that an earlier replacement left.",
    );
    for (const repo of ["___", "äö", " - "]) {
      expect(() => azureRepoSlug(repo), repo).toThrow(/has no letter a-z or digit/);
      const odd = remoteOf(`https://dev.azure.com/acme/Shop/_git/${encodeURIComponent(repo)}`);
      const { api, client } = setup({ remote: odd });
      const error = await caught(
        client.ensurePipeline(odd, { ...ENV, workflowFile: "x.yml", branch: "main" }),
      );
      expect(error.code, repo).toBe("INVALID_INPUT");
      expect(api.calls, repo).toEqual([]);
    }
  });

  it("names the folder the refused pipeline is in", async () => {
    const { api, client } = setup();
    await client.ensureEnvironment(remote, "production");
    api.reply("GET /Shop/_apis/build/definitions/41", {
      body: {
        id: 41,
        name: "opscrew-deploy",
        path: "\\OpsCrew\\web\\old",
        repository: { id: "repo-guid" },
        process: { type: 1 },
      },
    });
    api.reply("GET /Shop/_apis/build/definitions", {
      body: { count: 1, value: [{ id: 41, name: "opscrew-deploy" }] },
    });
    const error = await caught(
      client.ensurePipeline(remote, {
        workflowFile: ".azure-pipelines/opscrew-deploy.yml",
        environment: "production",
        branch: "main",
      }),
    );
    expect(error.message).toContain("\\OpsCrew\\web\\old\\opscrew-deploy");
  });

  it("refuses a pipeline of another repository that Azure DevOps returns for this one", async () => {
    const { api, client } = setup();
    await client.ensureEnvironment(remote, "production");
    const planted = {
      id: 41,
      name: "opscrew-deploy",
      folder: "\\OpsCrew\\web",
      configuration: { ...OWN_FILE, repository: { id: "other-guid" } },
    };
    api.state.pipelines.push(planted);
    api.reply("GET /Shop/_apis/build/definitions", {
      body: { count: 1, value: [{ id: 41, name: "opscrew-deploy", path: planted.folder }] },
    });
    const error = await caught(
      client.ensurePipeline(remote, {
        workflowFile: ".azure-pipelines/opscrew-deploy.yml",
        environment: "production",
        branch: "main",
      }),
    );
    expect(error.code).toBe("PROVIDER_ERROR");
    expect(error.message).toContain("\\OpsCrew\\web\\opscrew-deploy");
    expect(error.message).toContain("another repository");
    expect(api.state.pipelines).toEqual([planted]);
    expect(api.state.groups).toEqual([]);
    expect(api.state.permissions.size).toBe(0);
    expect(api.state.checks).toEqual([]);
  });

  /** Every call that uses the pipeline is refused, and nothing changes in Azure DevOps. */
  async function refused(pipeline: Partial<Planted>, code: string) {
    const { api, client } = setup();
    await client.ensureEnvironment(remote, "production");
    api.state.pipelines.push({
      id: 41,
      name: "opscrew-deploy",
      folder: "\\OpsCrew\\web",
      ...pipeline,
      configuration: {
        ...((pipeline.configuration as object) ?? OWN_FILE),
        repository: { id: api.state.repo.id },
      },
    });
    const { workflowFile } = DEPLOY;
    const errors: OpsCrewError[] = [];
    for (const call of [
      () => client.ensurePipeline(remote, DEPLOY),
      () => client.triggerPipeline(remote, { ref: "main", workflowFile }),
      () => client.listPipelineRuns(remote, { workflowFile }),
    ]) {
      errors.push(await caught(call()));
      expect(errors.at(-1)?.code).toBe(code);
    }
    expect(api.state.pipelines).toHaveLength(1);
    expect(api.state.groups).toEqual([]);
    expect(api.state.permissions.size).toBe(0);
    expect(api.state.checks).toEqual([]);
    return errors;
  }

  it.each([
    ["is a classic pipeline", { type: "designerJson" }],
    ["runs another file", { type: "yaml", path: "/.azure-pipelines/other.yml" }],
    ["runs another folder's file", { type: "yaml", path: "ci/opscrew-deploy.yml" }],
    ["runs a file of the same name in the root", { type: "yaml", path: "opscrew-deploy.yml" }],
  ])("refuses a pipeline of that name that %s, before any change", async (_what, configuration) => {
    for (const error of await refused({ configuration }, "PHASE_PRECONDITION")) {
      expect(error.message).toContain(
        "doesn't run OpsCrew's file .azure-pipelines/opscrew-deploy.yml",
      );
      expect(error.message).toContain("stopped before using it now");
      expect(error.hint).toContain("Delete it");
      expect(error.hint).toContain("give them new values");
      expect(error.hint).toContain("`opscrew rotate deploy-key`");
      expect(error.hint).toContain("`opscrew rotate registry-token`");
    }
  });

  it.each<[string, Partial<Planted>, string[]]>([
    [
      "variables",
      { variables: { BASH_ENV: { value: "do-not-print" }, "System.Debug": { value: "true" } } },
      ["the variable BASH_ENV"],
    ],
    [
      "a variable group",
      { variableGroups: [{ id: 5, name: "shared" }] },
      ["the variable group shared"],
    ],
    [
      "both, under a name in other letters",
      {
        name: "OpsCrew-Deploy",
        variables: { A: { value: "1" }, B: { value: "2" } },
        variableGroups: [{ id: 5, name: "shared" }],
      },
      ["\\OpsCrew-Deploy", "the variable A, the variable B, the variable group shared"],
    ],
  ])("refuses a pipeline with %s of its own, before any change", async (_what, own, named) => {
    for (const error of await refused(own, "PHASE_PRECONDITION")) {
      for (const text of named) expect(error.message).toContain(text);
      expect(`${error.message} ${error.hint}`).not.toMatch(/System\.Debug|do-not-print/);
      expect(error.hint).toContain("Edit > Variables");
      expect(error.hint).toContain("give them new values");
    }
  });

  it("takes its own pipeline with only the debug variable on it", async () => {
    const { api, client } = await provisioned();
    const own = api.state.pipelines.find((p) => p.name === "opscrew-deploy") as Planted;
    own.variables = { "system.debug": { value: "true" } };
    own.variableGroups = [];
    await client.ensurePipeline(remote, DEPLOY);
    expect(api.state.pipelines).toHaveLength(2);
  });

  it.each([
    ["type", { yamlFilename: "/.azure-pipelines/opscrew-deploy.yml" }],
    ["file", { type: 2 }],
    ["process", undefined],
  ])("stops with what to check when Azure DevOps leaves out its %s", async (_what, process) => {
    const { api, client } = await provisioned();
    const own = api.state.pipelines.find((p) => p.name === "opscrew-deploy") as Planted;
    const { id, name } = own;
    api.reply(`GET /Shop/_apis/build/definitions/${id}`, {
      body: { id, name, repository: { id: api.state.repo.id }, process },
    });
    const before = api.calls.length;
    const error = await caught(client.ensurePipeline(remote, DEPLOY));
    expect(error.code).toBe("PROVIDER_ERROR");
    expect(error.message).toContain("doesn't say what the pipeline");
    expect(error.hint).toContain("choose Edit");
    expect(error.hint).toContain(".azure-pipelines/opscrew-deploy.yml");
    expect(api.calls.slice(before).filter((c) => c.method !== "GET")).toEqual([]);
  });

  it("finds its pipeline again when the file is in the repository's root", async () => {
    const { api, client } = setup();
    await client.ensureEnvironment(remote, "production");
    const input = { ...DEPLOY, workflowFile: "opscrew-deploy.yml" };
    await client.ensurePipeline(remote, input);
    await client.ensurePipeline(remote, input);
    expect(api.state.pipelines.map((p) => p.configuration)).toEqual([
      expect.objectContaining({ path: "opscrew-deploy.yml" }),
    ]);
  });

  it("adds each branch check before it lets the pipeline in", async () => {
    const { api, client } = await provisioned();
    await client.setSecret(remote, "OPSCREW_SSH_PRIVATE_KEY", deployKey("order"), ENV);
    const ids = {
      variablegroup: api.state.groups[0]?.id,
      environment: api.state.environments[0]?.id,
      securefile: api.state.secureFiles[0]?.id,
    };
    for (const [type, id] of Object.entries(ids)) {
      const check = api.calls.findIndex((c) => {
        const body = c.body as { type?: { id: string }; resource?: { type: string } };
        return c.method === "POST" && body?.resource?.type === type && isTask(body.type as never);
      });
      const access = api.calls.findIndex(
        (c) => c.method === "PATCH" && c.path.endsWith(`pipelinepermissions/${type}/${id}`),
      );
      expect(check, type).toBeGreaterThan(-1);
      expect(access, type).toBeGreaterThan(check);
    }
  });

  it("takes its own pipeline again, also when Azure DevOps writes the file with a leading /", async () => {
    const { api, client } = await provisioned();
    const own = api.state.pipelines.find((p) => p.name === "opscrew-deploy");
    Object.assign(own?.configuration as object, { path: "/.azure-pipelines/opscrew-deploy.yml" });
    await client.ensurePipeline(remote, {
      workflowFile: ".azure-pipelines/opscrew-deploy.yml",
      environment: "production",
      branch: "main",
    });
    expect(api.state.pipelines).toHaveLength(2);
  });

  it("refuses a repository whose name a pipeline folder can't hold, before any request", async () => {
    const names = ["we\\b", "we/b", "we:b", "we*b", "we?b", 'we"b', "we<b", "we>b", "we;b", "we|b"];
    for (const name of [...names, "we\u0001b"]) {
      const odd = { ...remote, repo: name, fullPath: `${remote.owner}/${name}` };
      const { api, client } = setup({ remote: odd });
      const error = await caught(
        client.ensurePipeline(odd, {
          workflowFile: ".azure-pipelines/opscrew-deploy.yml",
          environment: "production",
          branch: "main",
        }),
      );
      expect(error.code, name).toBe("INVALID_INPUT");
      expect(error.message, name).toContain(JSON.stringify(name));
      expect(api.calls, name).toEqual([]);
    }
  });
});

describe("the repository's variable group", () => {
  const REPOSITORY_MARKER =
    "Managed by OpsCrew (opscrew-web_repository, repository repo-guid); do not edit.";
  const secret = fakeSecret("azure-devops-token", "repository-group");
  const own = { type: "yaml", path: "ops.yml", repository: { id: "repo-guid" } };
  const inRun = (id: number) => ({
    SYSTEM_DEFINITIONID: String(id),
    SYSTEM_TEAMPROJECTID: "PROJECT-GUID",
  });

  function withRun() {
    const world = setup();
    world.api.state.pipelines.push(
      { id: 7, name: "theirs", folder: "\\", configuration: {} },
      { id: 8, name: "ops", folder: "\\", configuration: own },
    );
    return world;
  }

  it("holds what belongs to no environment, for this run's pipeline and branch only", async () => {
    const { api, client } = withRun();
    const input = { branch: "main", env: inRun(8) };
    expect(await client.secretExists(remote, "OPSCREW_RECOVERY_KEY")).toBe(false);
    await client.limitRepositorySecrets(remote, input);
    const group = api.state.groups[0];
    expect(group).toMatchObject({
      name: "opscrew-web_repository",
      description: REPOSITORY_MARKER,
      variables: { OPSCREW_MANAGED: MANAGED },
    });
    expect(api.state.permissions.get(`variablegroup/${group?.id}`)).toEqual({
      allPipelines: { authorized: false },
      pipelines: [{ id: 8, authorized: true }],
    });
    expect(api.state.checks).toMatchObject([
      {
        resource: { type: "variablegroup", id: String(group?.id) },
        settings: { inputs: { allowedBranches: "refs/heads/main" } },
      },
    ]);

    await client.setSecret(remote, "OPSCREW_RECOVERY_KEY", secret);
    expect(api.state.groups[0]?.variables.OPSCREW_RECOVERY_KEY).toEqual({
      value: secret,
      isSecret: true,
    });
    expect(await client.secretExists(remote, "OPSCREW_RECOVERY_KEY")).toBe(true);
    // It is the repository's, not the environment's.
    expect(await client.secretExists(remote, "OPSCREW_RECOVERY_KEY", ENV)).toBe(false);

    // Again: the same group, one check, and no pipeline beside this run's.
    api.state.permissions.set(`variablegroup/${group?.id}`, {
      allPipelines: { authorized: true },
      pipelines: [
        { id: 7, authorized: true },
        { id: 8, authorized: true },
      ],
    });
    await client.limitRepositorySecrets(remote, input);
    expect(api.state.groups).toHaveLength(1);
    expect(api.state.checks).toHaveLength(1);
    expect(api.state.permissions.get(`variablegroup/${group?.id}`)).toEqual({
      allPipelines: { authorized: false },
      pipelines: [
        { id: 7, authorized: false },
        { id: 8, authorized: true },
      ],
    });
    await client.deleteSecret(remote, "OPSCREW_RECOVERY_KEY");
    expect(await client.secretExists(remote, "OPSCREW_RECOVERY_KEY")).toBe(false);
  });

  it("adds no pipeline outside a run, and keeps the ones the user allowed", async () => {
    const { api, client } = withRun();
    await client.limitRepositorySecrets(remote, { branch: "main", env: {} });
    const key = `variablegroup/${api.state.groups[0]?.id}`;
    expect(api.state.permissions.get(key)?.allPipelines).toEqual({ authorized: false });
    expect(api.state.permissions.get(key)?.pipelines).toEqual([]);
    api.state.permissions.set(key, {
      allPipelines: { authorized: true },
      pipelines: [{ id: 7, authorized: true }],
    });
    await client.limitRepositorySecrets(remote, { branch: "main", env: {} });
    expect(api.state.permissions.get(key)).toEqual({
      allPipelines: { authorized: false },
      pipelines: [{ id: 7, authorized: true }],
    });
  });

  it("is refused to a pipeline of another repository or project, before any change", async () => {
    const { api, client } = withRun();
    for (const env of [
      inRun(7),
      inRun(99),
      { ...inRun(8), SYSTEM_TEAMPROJECTID: "another-project" },
      { SYSTEM_DEFINITIONID: "8" },
      { SYSTEM_DEFINITIONID: "8/../7", SYSTEM_TEAMPROJECTID: "project-guid" },
    ]) {
      const error = await caught(client.limitRepositorySecrets(remote, { branch: "main", env }));
      expect(error.code).toBe("PHASE_PRECONDITION");
      expect(error.message).toContain("stored none");
    }
    expect(api.calls.filter((c) => c.method !== "GET")).toEqual([]);
  });

  it("is never taken over without OpsCrew's marker", async () => {
    const { api, client } = withRun();
    api.state.groups.push({
      id: 3,
      name: "opscrew-web_repository",
      type: "Vsts",
      variables: { MINE: { value: "1" } },
    });
    const limited = client.limitRepositorySecrets(remote, { branch: "main", env: inRun(8) });
    expect((await caught(limited)).message).toContain("opscrew-web_repository");
    await caught(client.secretExists(remote, "OPSCREW_RECOVERY_KEY"));
    await caught(client.setSecret(remote, "OPSCREW_RECOVERY_KEY", secret));
    expect(api.calls.filter((c) => c.method !== "GET")).toEqual([]);
  });

  it("stores nothing when Azure DevOps doesn't hold the limit", async () => {
    const { api, client } = withRun();
    api.reply("PATCH /Shop/_apis/pipelines/pipelinepermissions/variablegroup/", {
      body: { allPipelines: { authorized: true }, pipelines: [{ id: 8, authorized: true }] },
    });
    const limited = client.limitRepositorySecrets(remote, { branch: "main", env: inRun(8) });
    const error = await caught(limited);
    expect(error.message).toContain("to this run's pipeline");
    expect(error.hint).toContain("Pipeline permissions");
  });

  it("is described in the approval, with who may use it", () => {
    const said = (env: Record<string, string>) =>
      azureRecoveryKeyAccess({ remote, branch: "main", env });
    expect(said(inRun(8))).toContain("Only the pipeline of this run (id 8) may use it.");
    expect(said({})).toContain("No pipeline is added to it");
    expect(said({})).toContain("opscrew-web_repository");
  });
});

describe("the agent pool", () => {
  const workflowFile = ".azure-pipelines/opscrew-deploy.yml";
  const input = { workflowFile, pool: "Home" };
  const deployPipeline = (api: ReturnType<typeof setup>["api"]) =>
    api.state.pipelines.find((p) => p.name === "opscrew-deploy")?.id;

  it("is opened to OpsCrew's pipeline only, and stays as the user set it for others", async () => {
    const { api, client } = await provisioned();
    api.state.queues.push({ id: 41, name: "Home" }, { id: 42, name: "Other" });
    api.state.permissions.set("queue/41", { pipelines: [{ id: 7, authorized: true }] });
    await client.authorisePool(remote, input);
    const patch = api.calls.filter((c) => c.method === "PATCH").at(-1);
    expect(patch?.path).toBe("/Shop/_apis/pipelines/pipelinepermissions/queue/41");
    // Never `allPipelines`, and no other pipeline.
    expect(patch?.body).toEqual({ pipelines: [{ id: deployPipeline(api), authorized: true }] });
    expect(api.state.permissions.get("queue/41")?.pipelines).toEqual([
      { id: 7, authorized: true },
      { id: deployPipeline(api), authorized: true },
    ]);
    expect(api.state.permissions.has("queue/42")).toBe(false);

    const before = api.calls.length;
    await client.authorisePool(remote, input);
    expect(api.calls.slice(before).filter((c) => c.method !== "GET")).toEqual([]);
  });

  it("is left alone when it is open to every pipeline already", async () => {
    const { api, client } = await provisioned();
    api.state.queues.push({ id: 41, name: "Home" });
    api.state.permissions.set("queue/41", { allPipelines: { authorized: true }, pipelines: [] });
    const before = api.calls.length;
    await client.authorisePool(remote, input);
    expect(api.calls.slice(before).filter((c) => c.method !== "GET")).toEqual([]);
  });

  it("says what to do in Azure DevOps when it is missing or the rights are", async () => {
    const { api, client } = await provisioned();
    const missing = await caught(client.authorisePool(remote, input));
    expect(missing.message).toContain("no agent pool of that name");
    api.state.queues.push({ id: 41, name: "Home" });
    api.reply("GET /Shop/_apis/distributedtask/queues", { status: 403, body: {} });
    const scope = await caught(client.authorisePool(remote, input));
    api.reply("PATCH /Shop/_apis/pipelines/pipelinepermissions/queue/41", {
      status: 403,
      body: {},
    });
    const role = await caught(client.authorisePool(remote, input));
    for (const error of [missing, scope, role]) {
      expect(error.message).toContain(
        "could not let the pipeline opscrew-deploy use the agent pool Home",
      );
      expect(error.hint).toContain("Project settings > Agent pools > Home > Security");
      expect(error.hint).toContain("Agent Pools (Read)");
    }
    expect(api.state.permissions.has("queue/41")).toBe(false);
  });
});

describe("pipeline runs", () => {
  it("start the file's pipeline with runtime parameters on the branch, never variables", async () => {
    const { api, client } = await provisioned();
    const run = await client.triggerPipeline(remote, {
      ref: "main",
      workflowFile: ".azure-pipelines/opscrew-deploy.yml",
      inputs: { mode: "rollback", rollback_to: `sha256:${"a".repeat(64)}` },
    });
    const pipeline = api.state.pipelines.find((p) => p.name === "opscrew-deploy")?.id;
    const post = api.calls.at(-1);
    expect(post?.url).toBe(
      `https://dev.azure.com/acme/Shop/_apis/pipelines/${pipeline}/runs?api-version=7.1`,
    );
    expect(post?.body).toEqual({
      resources: { repositories: { self: { refName: "refs/heads/main" } } },
      templateParameters: { mode: "rollback", rollback_to: `sha256:${"a".repeat(64)}` },
    });
    expect(run).toMatchObject({ status: "running", ref: "main" });
    expect(run?.url).toContain(`buildId=${run?.id}`);
  });

  it("say when the pipeline isn't registered", async () => {
    const { client } = setup();
    const error = await caught(
      client.triggerPipeline(remote, { ref: "main", workflowFile: "opscrew-deploy.yml" }),
    );
    expect(error.code).toBe("PHASE_PRECONDITION");
    expect(error.hint).toContain("opscrew provision");
  });

  it("list by branch through the Build API and map every status", async () => {
    const { api, client } = await provisioned();
    const pipeline = api.state.pipelines.find((p) => p.name === "opscrew-deploy")?.id as number;
    const cases: [string, string | undefined, string][] = [
      ["notStarted", undefined, "queued"],
      ["postponed", undefined, "queued"],
      ["inProgress", undefined, "running"],
      ["cancelling", undefined, "running"],
      ["completed", "succeeded", "success"],
      ["completed", "failed", "failed"],
      ["completed", "partiallySucceeded", "failed"],
      ["completed", "canceled", "cancelled"],
      ["completed", "none", "unknown"],
      ["all", undefined, "unknown"],
    ];
    cases.forEach(([status, result], i) => {
      api.state.builds.push({
        id: 500 + i,
        status,
        ...(result !== undefined ? { result } : {}),
        sourceBranch: "refs/heads/main",
        sourceVersion: `sha${i}`,
        queueTime: "2026-12-01T00:00:00Z",
        definition: { id: pipeline },
      });
    });
    api.state.builds.push({
      id: 600,
      status: "completed",
      result: "succeeded",
      sourceBranch: "refs/heads/feature",
      sourceVersion: "other",
      queueTime: "2026-12-01T00:00:00Z",
      definition: { id: pipeline },
    });
    const runs = await client.listPipelineRuns(remote, {
      ref: "main",
      workflowFile: ".azure-pipelines/opscrew-deploy.yml",
      limit: 20,
    });
    expect(runs.map((r) => r.status)).toEqual(cases.map(([, , mapped]) => mapped));
    expect(runs[0]).toEqual({
      id: 500,
      status: "queued",
      url: "https://dev.azure.com/acme/_build/results?buildId=500",
      ref: "main",
      sha: "sha0",
      createdAt: "2026-12-01T00:00:00Z",
    });
    const list = api.calls.at(-1);
    expect(list?.query.get("branchName")).toBe("refs/heads/main");
    expect(list?.query.get("definitions")).toBe(String(pipeline));
    expect(list?.query.get("$top")).toBe("20");
    expect((await client.getPipelineRun(remote, 600)).ref).toBe("feature");
    expect(
      await client.listPipelineRuns(remote, { workflowFile: "opscrew-deploy-other.yml" }),
    ).toEqual([]);
  });

  it("call a succeeded run skipped unless every stage and job of it ran", async () => {
    const { api, client } = await provisioned();
    const ok = { type: "Job", result: "succeeded" };
    const cases: [{ type: string; result?: string }[], string][] = [
      [[{ type: "Stage", result: "succeeded" }, ok, ok], "success"],
      [[ok, { type: "Task", result: "skipped" }], "success"],
      [[ok, { type: "Job", result: "succeededWithIssues" }], "success"],
      [[ok, { type: "Stage", result: "skipped" }], "skipped"],
      [[ok, { type: "Phase", result: "skipped" }], "skipped"],
      [[{ type: "Job", result: "skipped" }], "skipped"],
      [[], "skipped"],
    ];
    for (const [i, [records, expected]] of cases.entries()) {
      api.state.builds.push({
        id: 800 + i,
        status: "completed",
        result: "succeeded",
        sourceBranch: "refs/heads/main",
        sourceVersion: "abc",
        queueTime: "2026-12-01T00:00:00Z",
        definition: { id: 1 },
        records,
      });
      expect((await client.getPipelineRun(remote, 800 + i)).status, String(i)).toBe(expected);
    }
  });

  it("retry by starting a new run with the old run's parameters on its branch", async () => {
    const { api, client } = await provisioned();
    const pipeline = api.state.pipelines.find((p) => p.name === "opscrew-deploy")?.id as number;
    api.state.builds.push({
      id: 700,
      status: "completed",
      result: "failed",
      sourceBranch: "refs/heads/release",
      sourceVersion: "abc",
      queueTime: "2026-12-01T00:00:00Z",
      definition: { id: pipeline },
      templateParameters: { mode: "deploy", rollback_to: "" },
    });
    await client.retryPipelineRun(remote, 700);
    const post = api.calls.at(-1);
    expect(post?.path).toBe(`/Shop/_apis/pipelines/${pipeline}/runs`);
    expect(post?.body).toEqual({
      resources: { repositories: { self: { refName: "refs/heads/release" } } },
      templateParameters: { mode: "deploy", rollback_to: "" },
    });
  });
});
