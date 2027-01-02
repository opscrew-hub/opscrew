import { fakeFetch, fakeSecret, fakeToken } from "@opscrew/core/testing";
import { describe, expect, it } from "vitest";
import {
  BITBUCKET_PACKAGES_REGISTRY,
  BITBUCKET_TOKEN_SCOPES,
  BitbucketClient,
  bitbucketContainerImage,
  definition,
  environmentTypeName,
  parseBitbucketRemote,
  resolveBitbucketToken,
} from "./index";

describe("@opscrew/git-bitbucket remote & image parsing", () => {
  it("has a token sample its pattern matches exactly once and never false-positives on base64 or ATBBT", () => {
    const [rule] = definition.credentials.tokenRules;
    if (!rule) throw new Error("expected a token rule");
    expect(rule.id).toBe("bitbucket-token");
    const sample = fakeToken(rule.sample);
    expect([...`token: ${sample}`.matchAll(rule.pattern)]).toHaveLength(1);
    // ATBBT is not a real Bitbucket token prefix and must not match.
    expect([...`token: ATBBT${fakeToken("{{alnum:32}}")}`.matchAll(rule.pattern)]).toEqual([]);
    // Ordinary base64 strings (including + and / right before ATCTT) must not match.
    const ordinaryBase64 = Buffer.from(
      "ordinary-config-payload-with-zero-secrets-1234567890",
    ).toString("base64");
    expect([...ordinaryBase64.matchAll(rule.pattern)]).toEqual([]);
    expect([...`YWJj/${sample}`.matchAll(rule.pattern)]).toEqual([]);
    expect([...`YWJj+${sample}`.matchAll(rule.pattern)]).toEqual([]);
    expect([..."abcATCTT123456789012345678901234".matchAll(rule.pattern)]).toEqual([]);
    expect([..."ATXYZ1234567890123456789012345678".matchAll(rule.pattern)]).toEqual([]);
  });

  it("parses Bitbucket Cloud HTTPS, x-token-auth, SCP SSH, and ssh:// remotes and rejects non-Cloud hosts", () => {
    expect(parseBitbucketRemote("https://bitbucket.org/acme/shop.git")).toEqual({
      host: "bitbucket.org",
      owner: "acme",
      repo: "shop",
      fullPath: "acme/shop",
    });
    expect(parseBitbucketRemote("https://x-token-auth@bitbucket.org/acme/shop.git")).toEqual({
      host: "bitbucket.org",
      owner: "acme",
      repo: "shop",
      fullPath: "acme/shop",
    });
    expect(parseBitbucketRemote("git@bitbucket.org:acme/shop.git")).toEqual({
      host: "bitbucket.org",
      owner: "acme",
      repo: "shop",
      fullPath: "acme/shop",
    });
    expect(parseBitbucketRemote("ssh://git@bitbucket.org/acme/shop.git")).toEqual({
      host: "bitbucket.org",
      owner: "acme",
      repo: "shop",
      fullPath: "acme/shop",
    });
    // Non-Bitbucket Cloud hosts are rejected cleanly in v1.
    expect(parseBitbucketRemote("https://github.com/acme/shop.git")).toBeUndefined();
    expect(
      parseBitbucketRemote("https://bitbucket.company.internal/scm/proj/shop.git"),
    ).toBeUndefined();
  });

  it("computes lower-case Bitbucket Packages and external registry container images with one consistent rule", () => {
    expect(bitbucketContainerImage({ host: "bitbucket.org", fullPath: "Acme/Shop" })).toBe(
      `${BITBUCKET_PACKAGES_REGISTRY}/acme/shop`,
    );
    expect(bitbucketContainerImage({ host: "bitbucket.org", fullPath: "Acme/Shop" }, "admin")).toBe(
      `${BITBUCKET_PACKAGES_REGISTRY}/acme/shop/admin`,
    );
    // External registryHost already carries the owner/namespace — never duplicate workspace.
    expect(
      bitbucketContainerImage(
        { host: "bitbucket.org", fullPath: "Acme/Shop" },
        undefined,
        "ghcr.io/acme",
      ),
    ).toBe("ghcr.io/acme/shop");
    expect(
      bitbucketContainerImage(
        { host: "bitbucket.org", fullPath: "Acme/Shop" },
        undefined,
        "docker.io/acme",
      ),
    ).toBe("docker.io/acme/shop");
    expect(
      bitbucketContainerImage(
        { host: "bitbucket.org", fullPath: "Acme/Shop" },
        undefined,
        "acmeshop.azurecr.io",
      ),
    ).toBe("acmeshop.azurecr.io/shop");
  });

  it("maps environment types by exact segment so products-staging is Staging, never Production", () => {
    expect(environmentTypeName("opscrew-production")).toBe("Production");
    expect(environmentTypeName("opscrew-prod")).toBe("Production");
    expect(environmentTypeName("opscrew-products-staging")).toBe("Staging");
    expect(environmentTypeName("opscrew-staging")).toBe("Staging");
    expect(environmentTypeName("opscrew-dev")).toBe("Test");
  });

  it("resolves BITBUCKET_TOKEN from env", async () => {
    expect(await resolveBitbucketToken({})).toBeUndefined();
    expect(await resolveBitbucketToken({ BITBUCKET_TOKEN: "  tok123  " })).toBe("tok123");
  });
});

describe("BitbucketClient REST API 2.0", () => {
  const accessToken = `ATCTT${fakeToken("{{alnum:32}}")}`;
  const parsed = parseBitbucketRemote("https://bitbucket.org/acme/shop.git");
  if (!parsed) throw new Error("expected Bitbucket remote");
  const remote = parsed;

  it("uses Bearer auth for Repository Access Tokens", async () => {
    const authHeaders: string[] = [];
    const fetch: typeof globalThis.fetch = async (_input, init) => {
      const headers = (init?.headers ?? {}) as Record<string, string>;
      authHeaders.push(headers.Authorization ?? "");
      return new Response(JSON.stringify({ username: "alice" }), { status: 200 });
    };

    const bearerClient = new BitbucketClient({ token: accessToken, fetch });
    expect(await bearerClient.whoAmI()).toBe("alice");
    expect(authHeaders[0]).toBe(`Bearer ${accessToken}`);
  });

  it("falls back to repo verification for repository-scoped ATCTT tokens when /2.0/user returns 403", async () => {
    const { fetch } = fakeFetch(
      {
        "GET /user": { status: 403, body: { error: { message: "Forbidden" } } },
        "GET /repositories/acme/shop": {
          body: {
            uuid: "{repo-uuid}",
            full_name: "acme/shop",
            is_private: true,
            mainbranch: { name: "main" },
            links: { html: { href: "https://bitbucket.org/acme/shop" } },
          },
        },
      },
      { base: "https://api.bitbucket.org/2.0" },
    );
    const connector = definition.createConnector({ token: accessToken, remote, fetch });
    expect(await connector.verifyCredentials()).toEqual({
      ok: true,
      identity: "repo-token:acme/shop",
      message: "Bitbucket token works on bitbucket.org (signed in as repo-token:acme/shop).",
    });
  });

  it("names the scope a refused start of a pipeline likely lacks", async () => {
    const refused = (status: number) =>
      new BitbucketClient({
        token: accessToken,
        fetch: async () =>
          new Response(JSON.stringify({ error: { message: "Forbidden" } }), { status }),
      });
    await expect(refused(403).triggerPipeline(remote, { ref: "main" })).rejects.toMatchObject({
      code: "CREDENTIALS_INVALID",
      message: "Bitbucket refused to start a pipeline on main: Forbidden.",
      hint: expect.stringContaining("both `pipeline` and `pipeline:write`"),
    });
    // A token Bitbucket doesn't know, and other requests, get the general advice.
    for (const other of [
      refused(401).triggerPipeline(remote, { ref: "main" }),
      refused(403).getRepo(remote),
    ]) {
      await expect(other).rejects.toMatchObject({
        hint: expect.stringContaining("Check BITBUCKET_TOKEN"),
      });
    }
    expect(BITBUCKET_TOKEN_SCOPES.join()).toContain("pipeline, pipeline:write");
  });

  it("takes a repository for private only when Bitbucket says so", async () => {
    for (const [said, expected] of [
      [{ is_private: true }, true],
      [{ is_private: false }, false],
      [{}, false],
    ] as const) {
      const { fetch } = fakeFetch(
        {
          "GET /repositories/acme/shop": {
            body: {
              uuid: "{repo-uuid}",
              full_name: "acme/shop",
              ...said,
              mainbranch: { name: "main" },
              links: { html: { href: "https://bitbucket.org/acme/shop" } },
            },
          },
        },
        { base: "https://api.bitbucket.org/2.0" },
      );
      const client = new BitbucketClient({ token: accessToken, fetch });
      expect((await client.getRepo(remote)).private).toBe(expected);
    }
  });

  it("manages deployment environments and secured environment & repository variables and redacts errors", async () => {
    const envVars: Array<{ uuid: string; key: string; value: string; secured: boolean }> = [];
    const repoVars: Array<{ uuid: string; key: string; value: string; secured: boolean }> = [];
    const envs: Array<{ uuid: string; name: string; type: string }> = [];

    const fetch: typeof globalThis.fetch = async (input, init) => {
      const url = String(input);
      const method = (init?.method ?? "GET").toUpperCase();
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};

      if (url.endsWith("/repositories/acme/shop/environments")) {
        if (method === "GET") {
          return new Response(JSON.stringify({ values: envs }), { status: 200 });
        }
        if (method === "POST") {
          const created = {
            uuid: `{env-${envs.length + 1}}`,
            name: String(body.name),
            type: String((body.environment_type as { name?: string })?.name ?? ""),
          };
          envs.push(created);
          return new Response(JSON.stringify(created), { status: 201 });
        }
      }
      if (url.includes("/deployments_config/environments/%7Benv-1%7D/variables")) {
        if (method === "GET") {
          return new Response(JSON.stringify({ values: envVars }), { status: 200 });
        }
        if (method === "POST") {
          const item = {
            uuid: `{var-${envVars.length + 1}}`,
            key: String(body.key),
            value: String(body.value),
            secured: Boolean(body.secured),
          };
          envVars.push(item);
          return new Response(JSON.stringify(item), { status: 201 });
        }
        if (method === "PUT") {
          const item = envVars.find((v) => url.endsWith(encodeURIComponent(v.uuid)));
          if (item) {
            item.value = String(body.value);
            item.secured = Boolean(body.secured);
          }
          return new Response(JSON.stringify(item ?? {}), { status: 200 });
        }
        if (method === "DELETE") {
          const idx = envVars.findIndex((v) => url.endsWith(encodeURIComponent(v.uuid)));
          if (idx >= 0) envVars.splice(idx, 1);
          return new Response(null, { status: 204 });
        }
      }
      if (url.includes("/pipelines_config/variables/")) {
        if (method === "GET") {
          return new Response(JSON.stringify({ values: repoVars }), { status: 200 });
        }
        if (method === "POST") {
          const item = {
            uuid: `{rvar-${repoVars.length + 1}}`,
            key: String(body.key),
            value: String(body.value),
            secured: Boolean(body.secured),
          };
          repoVars.push(item);
          return new Response(JSON.stringify(item), { status: 201 });
        }
      }
      return new Response(JSON.stringify({ error: { message: `Unhandled ${method} ${url}` } }), {
        status: 404,
      });
    };

    const client = new BitbucketClient({ token: accessToken, fetch });
    const secretVal = fakeSecret("generic-password", "bb-deploy-secret");
    const updatedVal = fakeSecret("generic-password", "bb-deploy-secret-v2");
    const recoveryKey = fakeSecret("generic-password", "bb-recovery-key");

    // Refuses to touch user-owned environments without the `opscrew-` prefix.
    await expect(client.ensureEnvironment(remote, "production")).rejects.toMatchObject({
      code: "PHASE_PRECONDITION",
      message: /opscrew-/,
    });

    await client.setSecret(remote, "OPSCREW_APP_ENV", secretVal, {
      environment: "opscrew-production",
    });
    expect(envs).toEqual([{ uuid: "{env-1}", name: "opscrew-production", type: "Production" }]);
    expect(envVars).toEqual([
      { uuid: "{var-1}", key: "OPSCREW_APP_ENV", value: secretVal, secured: true },
    ]);
    expect(
      await client.secretExists(remote, "OPSCREW_APP_ENV", { environment: "opscrew-production" }),
    ).toBe(true);

    // Updating existing variable performs PUT in place with secured: true.
    await client.setSecret(remote, "OPSCREW_APP_ENV", updatedVal, {
      environment: "opscrew-production",
    });
    expect(envVars).toHaveLength(1);
    expect(envVars[0]?.value).toBe(updatedVal);
    expect(envVars[0]?.secured).toBe(true);

    // Repository-scoped variable (e.g. OPSCREW_RECOVERY_KEY).
    await client.setSecret(remote, "OPSCREW_RECOVERY_KEY", recoveryKey);
    expect(repoVars).toEqual([
      { uuid: "{rvar-1}", key: "OPSCREW_RECOVERY_KEY", value: recoveryKey, secured: true },
    ]);

    await client.deleteSecret(remote, "OPSCREW_APP_ENV", { environment: "opscrew-production" });
    expect(
      await client.secretExists(remote, "OPSCREW_APP_ENV", { environment: "opscrew-production" }),
    ).toBe(false);

    // Refuses to adopt a case-clashing user-created environment.
    envs.push({ uuid: "{env-clash}", name: "OpsCrew-Staging", type: "Staging" });
    await expect(client.ensureEnvironment(remote, "opscrew-staging")).rejects.toMatchObject({
      code: "PHASE_PRECONDITION",
      message: /did not create/,
    });
  });

  it("manages pull requests, deploy keys, pipelines, and self-hosted runners", async () => {
    const runnerSecret = fakeSecret("generic-password", "bb-runner-secret");
    const { fetch, calls } = fakeFetch(
      {
        "GET /repositories/acme/shop/pullrequests": { body: { values: [] } },
        "POST /repositories/acme/shop/pullrequests": {
          status: 201,
          body: {
            id: 14,
            title: "Add OpsCrew deploy",
            links: { html: { href: "https://bitbucket.org/acme/shop/pull-requests/14" } },
            source: { branch: { name: "opscrew/deploy-setup" } },
            destination: { branch: { name: "main" } },
          },
        },
        "POST /repositories/acme/shop/deploy-keys": {
          status: 201,
          body: { id: 99, label: "opscrew-deploy", key: "ssh-ed25519 AAAA..." },
        },
        "POST /repositories/acme/shop/pipelines": {
          status: 201,
          body: {
            uuid: "{pipe-1}",
            build_number: 42,
            created_on: "2026-12-03T10:00:00Z",
            state: { name: "IN_PROGRESS" },
            target: { ref_name: "main", commit: { hash: "abcdef1234" } },
          },
        },
        "GET /repositories/acme/shop/pipelines/42": {
          body: {
            uuid: "{pipe-1}",
            build_number: 42,
            state: { name: "COMPLETED", result: { name: "SUCCESSFUL" } },
            target: {
              type: "pipeline_ref_target",
              ref_type: "branch",
              ref_name: "main",
              commit: { hash: "abcdef1234" },
            },
          },
        },
        "GET /repositories/acme/shop/pipelines/43": {
          body: {
            uuid: "{pipe-2}",
            build_number: 43,
            state: { name: "COMPLETED", result: { name: "FAILED" } },
            target: {
              type: "pipeline_ref_target",
              ref_type: "branch",
              ref_name: "main",
              selector: { type: "custom", pattern: "rollback" },
            },
          },
        },
        "POST /repositories/acme/shop/pipelines-config/runners": {
          status: 201,
          body: {
            uuid: "{runner-uuid-1}",
            name: "opscrew-shop",
            labels: ["self.hosted", "linux", "opscrew"],
            state: { status: "ONLINE" },
            oauth_client: { id: "oauth-id-1", secret: runnerSecret },
          },
        },
        "GET /repositories/acme/shop/pipelines-config/runners": {
          body: {
            values: [
              {
                uuid: "{runner-uuid-1}",
                name: "opscrew-shop",
                labels: ["self.hosted", "linux", "opscrew"],
                state: { status: "ONLINE" },
              },
            ],
          },
        },
        "DELETE /repositories/acme/shop/pipelines-config/runners/%7Brunner-uuid-1%7D": {
          status: 204,
          body: {},
        },
      },
      { base: "https://api.bitbucket.org/2.0" },
    );

    const client = new BitbucketClient({ token: accessToken, fetch });
    const pr = await client.createChangeRequest(remote, {
      title: "Add OpsCrew deploy",
      body: "Deployment setup",
      head: "opscrew/deploy-setup",
      base: "main",
    });
    expect(pr).toEqual({
      number: 14,
      url: "https://bitbucket.org/acme/shop/pull-requests/14",
      title: "Add OpsCrew deploy",
      head: "opscrew/deploy-setup",
      base: "main",
    });

    const dk = await client.addDeployKey(remote, "ssh-ed25519 AAAA...", "opscrew-deploy");
    expect(dk).toEqual({ id: 99, label: "opscrew-deploy", key: "ssh-ed25519 AAAA..." });

    const run = await client.triggerPipeline(remote, { ref: "main" });
    expect(run).toMatchObject({
      id: 42,
      status: "running",
      url: "https://bitbucket.org/acme/shop/pipelines/results/42",
      ref: "main",
    });
    const ran = await client.getPipelineRun(remote, 42);
    expect(ran.status).toBe("success");
    expect(ran.uuid).toEqual(expect.any(String));
    // This answer doesn't name the run's variables, which isn't the same as naming none.
    expect(ran.variableNames).toBeUndefined();
    // Retrying a custom rollback run must refuse instead of triggering a branch deploy!
    await expect(client.retryPipelineRun(remote, 43)).rejects.toMatchObject({
      code: "PHASE_PRECONDITION",
      message: /custom rollback/,
    });

    const runnerToken = await client.createRunnerToken(remote, { labels: ["opscrew"] });
    expect(runnerToken.token).toBe(`oauth-id-1:${runnerSecret}`);
    const runners = await client.listRunners(remote);
    expect(runners).toHaveLength(1);
    expect(runners[0]?.online).toBe(true);
    await client.deleteRunner(remote, runners[0]?.id as number);
    expect(
      calls.some(
        (c) =>
          c.method === "DELETE" &&
          c.path === "/repositories/acme/shop/pipelines-config/runners/%7Brunner-uuid-1%7D",
      ),
    ).toBe(true);
  });
});

describe("BitbucketClient lists of several pages", () => {
  const remote = { host: "bitbucket.org", owner: "acme", repo: "shop", fullPath: "acme/shop" };
  const page = (values: unknown[], next?: string) =>
    new Response(JSON.stringify({ values, ...(next === undefined ? {} : { next }) }), {
      status: 200,
    });
  const variable = { uuid: "{v1}", key: "OPSCREW_HOST", value: "", secured: true };
  const client = (next: string) => {
    const urls: string[] = [];
    const fetch: typeof globalThis.fetch = async (input) => {
      urls.push(String(input));
      return urls.length === 1 ? page([], next) : page([variable]);
    };
    return { urls, api: new BitbucketClient({ token: fakeSecret("bitbucket-token"), fetch }) };
  };

  it("reads the next page at Bitbucket's API", async () => {
    const next = "https://api.bitbucket.org/2.0/repositories/acme/shop/variables?page=2";
    const { urls, api } = client(next);
    expect(await api.secretExists(remote, "OPSCREW_HOST")).toBe(true);
    expect(urls).toHaveLength(2);
    expect(urls[1]).toBe(next);
  });

  it("stops when the next page is anywhere else", async () => {
    for (const next of [
      "https://api.example.com/2.0/repositories/acme/shop/variables?page=2",
      "https://api.bitbucket.org.example.com/2.0/variables?page=2",
      "http://api.bitbucket.org/2.0/variables?page=2",
    ]) {
      const { urls, api } = client(next);
      await expect(api.secretExists(remote, "OPSCREW_HOST"), next).rejects.toMatchObject({
        code: "PROVIDER_ERROR",
        message: expect.stringContaining("its next page isn't at Bitbucket's API"),
      });
      expect(urls).toHaveLength(1);
    }
  });
});

describe("the variables a run was started with (#638)", () => {
  const remote = { host: "bitbucket.org", owner: "acme", repo: "shop", fullPath: "acme/shop" };
  const read = async (variables: unknown) => {
    const fetch = async () =>
      new Response(JSON.stringify({ uuid: "{p}", build_number: 42, variables }), { status: 200 });
    const client = new BitbucketClient({ token: fakeSecret("bitbucket-token"), fetch });
    return (await client.getPipelineRun(remote, 42)).variableNames;
  };

  it("are named, never with a value, and unknown when the answer has none or odd ones", async () => {
    expect(
      await read([
        { key: "OP", value: "scan" },
        { key: "HCLOUD_TOKEN", secured: true },
      ]),
    ).toEqual(["OP", "HCLOUD_TOKEN"]);
    expect(await read([])).toEqual([]);
    expect(await read(undefined)).toBeUndefined();
    expect(await read("odd")).toBeUndefined();
  });
});

describe("a pipeline's steps (#775)", () => {
  it("are its jobs, one that never ran as skipped", async () => {
    const remote = { host: "bitbucket.org", owner: "acme", repo: "shop", fullPath: "acme/shop" };
    const step = (name: string, state: string, result?: string) => ({
      name,
      state: { name: state, ...(result === undefined ? {} : { result: { name: result } }) },
    });
    const asked: string[] = [];
    const client = new BitbucketClient({
      token: fakeSecret("bitbucket-token"),
      fetch: async (input) => {
        const { pathname } = new URL(String(input));
        asked.push(pathname);
        const body = pathname.endsWith("/steps")
          ? {
              values: [
                step("Build", "COMPLETED", "SUCCESSFUL"),
                step("Deploy", "COMPLETED", "NOT_RUN"),
                step("Later", "READY"),
                step("Broken", "COMPLETED", "ERROR"),
              ],
            }
          : { uuid: "{p}", build_number: 42 };
        return new Response(JSON.stringify(body), { status: 200 });
      },
    });
    expect(await client.listPipelineJobs(remote, 42)).toEqual([
      { name: "Build", status: "success" },
      { name: "Deploy", status: "skipped" },
      { name: "Later", status: "queued" },
      { name: "Broken", status: "failed" },
    ]);
    expect(asked.at(-1)).toMatch(/\/pipelines\/%7Bp%7D\/steps$/);
  });
});

describe("the pipeline a command runs in", () => {
  it("is this repository's alone, and none where a variable is missing", () => {
    const own = (env: Record<string, string | undefined>) =>
      definition.runs?.ownId(env, { fullPath: "Acme/shop" });
    const here = { BITBUCKET_BUILD_NUMBER: "12", BITBUCKET_REPO_FULL_NAME: "acme/Shop" };
    expect(own(here)).toBe(12);
    expect(own({ ...here, BITBUCKET_REPO_FULL_NAME: "acme/other" })).toBeUndefined();
    expect(own({ ...here, BITBUCKET_REPO_FULL_NAME: undefined })).toBeUndefined();
    expect(own({ ...here, BITBUCKET_BUILD_NUMBER: undefined })).toBeUndefined();
    expect(own({ CI_PIPELINE_ID: "12" })).toBeUndefined();
  });
});

describe("Bitbucket's own wording", () => {
  it("says where shared secrets go, who can read them and how to limit that", () => {
    const { wording } = definition;
    expect(wording?.sharedSecrets).toMatchObject({
      environment: "opscrew-cloud",
      limit:
        "On Premium, limit it to named people in Repository settings > Deployments > opscrew-cloud > Deployment permissions.",
    });
    const remote = { host: "bitbucket.org", owner: "acme", repo: "shop", fullPath: "acme/shop" };
    expect(wording?.recoveryKeyPlace?.(remote)).toBe(
      "Repository settings > Deployments > opscrew-cloud, with Secured on",
    );
    expect(wording?.secretsNotice?.({ environment: "production", branch: "main" })).toBe(
      'Bitbucket Cloud security note: on Free and Standard workspaces, anyone who can push a branch can add "deployment: production" in bitbucket-pipelines.yml and read these deployment secrets. On Bitbucket Cloud Premium, restrict "production" manually in Repository settings > Deployments > production > Deployment permissions (allow branch "main" and Admins only).',
    );
  });
});
