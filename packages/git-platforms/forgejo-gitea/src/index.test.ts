import type { FetchLike } from "@opscrew/contracts";
import { OpsCrewError } from "@opscrew/core";
import { fakeSecret } from "@opscrew/core/testing";
import { describe, expect, it } from "vitest";
import {
  forgeContainerImage,
  forgejoDefinition,
  giteaDefinition,
  parseForgejoRemote,
  parseGiteaRemote,
} from "./index";

interface RecordedRequest {
  method: string;
  url: string;
  headers: Record<string, string>;
  body: unknown;
}

function makeFakeFetch(
  handler: (req: RecordedRequest) => {
    status: number;
    body?: unknown;
    headers?: Record<string, string | undefined>;
  },
): { fetch: FetchLike; requests: RecordedRequest[] } {
  const requests: RecordedRequest[] = [];
  const fetch: FetchLike = async (input, init) => {
    const url = typeof input === "string" ? input : input.toString();
    const method = (init?.method ?? "GET").toUpperCase();
    const headers: Record<string, string> = {};
    if (init?.headers && !(init.headers instanceof Headers) && !Array.isArray(init.headers)) {
      for (const [k, v] of Object.entries(init.headers)) {
        if (typeof v === "string") headers[k.toLowerCase()] = v;
      }
    }
    const rawBody = typeof init?.body === "string" ? init.body : undefined;
    let parsedBody: unknown;
    if (rawBody) {
      try {
        parsedBody = JSON.parse(rawBody);
      } catch {
        parsedBody = rawBody;
      }
    }
    const req: RecordedRequest = { method, url, headers, body: parsedBody };
    requests.push(req);
    const res = handler(req);
    const resHeaders: Record<string, string> = { "content-type": "application/json" };
    for (const [k, v] of Object.entries(res.headers ?? {})) {
      if (v !== undefined) resHeaders[k] = v;
    }
    return new Response(res.body === undefined ? null : JSON.stringify(res.body), {
      status: res.status,
      headers: resHeaders,
    });
  };
  return { fetch, requests };
}

describe("parseForgejoRemote & parseGiteaRemote", () => {
  it("parses Codeberg, self-hosted Forgejo, Gitea.com, and self-hosted Gitea URLs", () => {
    expect(parseForgejoRemote("https://codeberg.org/alice/demo.git")).toEqual({
      host: "codeberg.org",
      owner: "alice",
      repo: "demo",
      fullPath: "alice/demo",
    });
    expect(parseForgejoRemote("git@forgejo.example.internal:team/app.git")?.host).toBe(
      "forgejo.example.internal",
    );
    expect(
      parseForgejoRemote("git@git.company.internal:team/app.git", {
        FORGEJO_HOST: "https://git.company.internal/",
      })?.fullPath,
    ).toBe("team/app");
    expect(parseGiteaRemote("ssh://git@gitea.com:2222/bob/web.git")?.fullPath).toBe("bob/web");
    expect(
      parseGiteaRemote("https://code.internal/bob/web.git", { GITEA_HOST: "code.internal" })
        ?.fullPath,
    ).toBe("bob/web");
    expect(parseForgejoRemote("https://github.com/octo/repo.git")).toBeUndefined();
    expect(parseGiteaRemote("https://gitlab.com/group/repo.git")).toBeUndefined();
    // Substring-only matches must not match; detection requires a DNS label boundary.
    expect(parseForgejoRemote("https://myforgejohost.example.com/team/app.git")).toBeUndefined();
    expect(parseGiteaRemote("https://notgitea.example.com/team/app.git")).toBeUndefined();
    expect(parseGiteaRemote("https://code.gitea.internal/team/app.git")?.host).toBe(
      "code.gitea.internal",
    );
  });

  it("gives an http:// origin the https port of the user's setting, never its own port", () => {
    for (const [parse, variable] of [
      [parseForgejoRemote, "FORGEJO_HOST"],
      [parseGiteaRemote, "GITEA_HOST"],
    ] as const) {
      const url = "http://git.example.com:8080/team/app.git";
      expect(parse(url, { [variable]: "https://git.example.com:3000/" })?.host).toBe(
        "git.example.com:3000",
      );
      expect(parse(url, { [variable]: "git.example.com" })).toMatchObject({
        host: "git.example.com",
        fullPath: "team/app",
      });
      // An https origin keeps the port it has.
      expect(
        parse("https://Git.Example.com:3443/team/app.git", { [variable]: "git.example.com" })?.host,
      ).toBe("git.example.com:3443");
    }
  });

  it("gives an SSH remote the https port of the user's setting for the same host", () => {
    for (const [parse, variable] of [
      [parseForgejoRemote, "FORGEJO_HOST"],
      [parseGiteaRemote, "GITEA_HOST"],
    ] as const) {
      const env = { [variable]: "https://git.example.com:3000/" };
      for (const url of [
        "git@git.example.com:team/app.git",
        "ssh://git@git.example.com:2222/team/app.git",
      ]) {
        expect(parse(url, env)?.host, url).toBe("git.example.com:3000");
      }
      expect(parse("git@other.example.com:team/app.git", env)).toBeUndefined();
    }
  });

  it("formats container image names for default and custom registry hosts", () => {
    expect(forgeContainerImage({ host: "codeberg.org", fullPath: "Alice/Demo" })).toBe(
      "codeberg.org/alice/demo",
    );
    expect(
      forgeContainerImage(
        { host: "gitea.example.com", fullPath: "Org/App" },
        "docs",
        "registry.example.com",
      ),
    ).toBe("registry.example.com/org/app/docs");
  });
});

describe("the environment's tokens", () => {
  it("go only to the public host and the user's own", async () => {
    const runner = { run: () => Promise.reject(new Error("not asked")) };
    for (const [definition, id, publicHost] of [
      [forgejoDefinition, "FORGEJO", "codeberg.org"],
      [giteaDefinition, "GITEA", "gitea.com"],
    ] as const) {
      const token = fakeSecret("forgejo-token", id);
      const env = { [`${id}_TOKEN`]: token };
      const own = `${id.toLowerCase()}.example.com`;
      expect(await definition.resolveToken(env, runner, publicHost)).toBe(token);
      await expect(definition.resolveToken(env, runner, own)).rejects.toMatchObject({
        code: "CREDENTIALS_MISSING",
        hint: expect.stringContaining(`set ${id}_HOST=${own}`),
      });
      const named = { ...env, [`${id}_HOST`]: own };
      expect(await definition.resolveToken(named, runner, own)).toBe(token);
    }
  });
});

describe("ForgejoGiteaClient protocol behavior (Forgejo vs Gitea)", () => {
  const forgejoToken = fakeSecret("forgejo-token");
  const giteaToken = fakeSecret("gitea-token");

  it("registers a Forgejo runner through the API, and handles dispatch return_run_info, and ActionRun fields", async () => {
    const remote = parseForgejoRemote("https://codeberg.org/alice/demo.git");
    if (!remote) throw new Error("expected Forgejo remote");
    const { fetch, requests } = makeFakeFetch((req) => {
      if (req.method === "GET" && req.url.endsWith("/api/v1/user")) {
        return { status: 200, body: { login: "alice" } };
      }
      if (req.method === "POST" && req.url.endsWith("/repos/alice/demo/actions/runners")) {
        return { status: 201, body: { id: 8, uuid: "runner-uuid", token: "fj-runner-token" } };
      }
      if (req.method === "GET" && req.url.endsWith("/api/v1/version")) {
        return { status: 200, body: { version: "15.0.4+gitea-1.22.0" } };
      }
      if (
        req.method === "POST" &&
        req.url.includes("/actions/workflows/opscrew-deploy.yml/dispatches")
      ) {
        return { status: 201, body: { id: 42, run_number: 7 } };
      }
      if (req.method === "GET" && req.url.includes("/actions/runs?")) {
        return {
          status: 200,
          body: {
            total_count: 1,
            workflow_runs: [
              {
                id: 42,
                status: "success",
                prettyref: "main",
                commit_sha: "abc123",
                created: "2026-11-26T10:00:00Z",
                index_in_repo: 7,
                workflow_id: "opscrew-deploy.yml",
              },
            ],
          },
        };
      }
      if (req.method === "PUT" && req.url.includes("/actions/secrets/OPSCREW_HOST")) {
        return { status: 204 };
      }
      if (req.method === "GET" && req.url.includes("/actions/secrets?")) {
        return { status: 200, body: [{ name: "OPSCREW_HOST" }] };
      }
      return { status: 404, body: { message: `unexpected ${req.method} ${req.url}` } };
    });

    const connector = forgejoDefinition.createConnector({
      token: forgejoToken,
      host: "codeberg.org",
      fetch,
    });
    const check = await connector.verifyCredentials();
    expect(check).toMatchObject({ ok: true, identity: "alice" });
    const client = connector.client;
    if (!client) throw new Error("expected Forgejo client");

    const envCap = await client.environmentCapability(remote);
    expect(envCap.available).toBe(false);

    expect(await client.createRunnerToken(remote, { description: "demo-prod" })).toEqual({
      token: "fj-runner-token",
      runnerId: 8,
      runnerUuid: "runner-uuid",
    });
    expect(requests.find((r) => r.url.endsWith("/actions/runners"))?.body).toMatchObject({
      name: "demo-prod",
    });
    expect(await client.hostVersion?.(remote)).toBe("15.0.4+gitea-1.22.0");

    await expect(client.triggerPipeline(remote, { ref: "main" })).rejects.toThrow(
      /workflowFile is required/,
    );

    const dispatched = await client.triggerPipeline(remote, {
      ref: "main",
      workflowFile: ".forgejo/workflows/opscrew-deploy.yml",
      inputs: { digest: "sha256:aaa" },
    });
    expect(dispatched).toMatchObject({
      id: 42,
      status: "queued",
      url: "https://codeberg.org/alice/demo/actions/runs/7",
    });
    const dispatchReq = requests.find((r) => r.url.includes("/dispatches"));
    expect(dispatchReq?.body).toMatchObject({ ref: "main", return_run_info: true });

    const runs = await client.listPipelineRuns(remote, { ref: "main", limit: 5 });
    expect(runs).toEqual([
      {
        id: 42,
        status: "success",
        url: "https://codeberg.org/alice/demo/actions/runs/7",
        ref: "main",
        sha: "abc123",
        createdAt: "2026-11-26T10:00:00Z",
      },
    ]);

    await client.setSecret(remote, "OPSCREW_HOST", "203.0.113.10");
    expect(await client.secretExists(remote, "OPSCREW_HOST")).toBe(true);
  });

  it.each([
    ["Forgejo", "8.0", parseForgejoRemote("https://codeberg.org/alice/demo.git")],
    ["Gitea", "1.22", parseGiteaRemote("https://gitea.com/alice/demo.git")],
  ])(
    "says that an older %s can't list its secrets when it has to be sure",
    async (name, version, remote) => {
      if (!remote) throw new Error("expected a remote");
      const { fetch } = makeFakeFetch(() => ({ status: 404, body: { message: "not found" } }));
      const definition = name === "Forgejo" ? forgejoDefinition : giteaDefinition;
      const { client } = definition.createConnector({
        token: forgejoToken,
        host: remote.host,
        fetch,
      });
      if (!client) throw new Error("expected a client");
      expect(await client.secretExists(remote, "OPSCREW_HOST")).toBe(false);
      await expect(
        client.secretExists(remote, "OPSCREW_RECOVERY_KEY", { sure: true }),
      ).rejects.toMatchObject({
        code: "PHASE_PRECONDITION",
        message: expect.stringContaining(`older than ${name} ${version}`),
        hint: expect.stringContaining("--recipient <age1…>"),
      });
    },
  );

  it.each([
    ["Forgejo", forgejoDefinition, parseForgejoRemote("https://codeberg.org/alice/demo.git")],
    ["Gitea", giteaDefinition, parseGiteaRemote("https://gitea.com/alice/demo.git")],
  ])(
    "reads a variable's value on %s, and tells a missing one from no answer",
    async (_name, definition, remote) => {
      if (!remote) throw new Error("expected a remote");
      let status = 200;
      const { fetch, requests } = makeFakeFetch(() => ({
        status,
        body: status === 200 ? { name: "OPSCREW_AGENT_URL", data: "wss://a.example.com" } : {},
      }));
      const { client } = definition.createConnector({
        token: forgejoToken,
        host: remote.host,
        fetch,
      });
      expect(await client?.readVariable?.(remote, "OPSCREW_AGENT_URL")).toBe("wss://a.example.com");
      expect(requests.at(-1)?.url).toMatch(
        /\/repos\/alice\/demo\/actions\/variables\/OPSCREW_AGENT_URL$/,
      );
      status = 404;
      expect(await client?.readVariable?.(remote, "OPSCREW_AGENT_URL")).toBeUndefined();
      status = 403;
      await expect(client?.readVariable?.(remote, "OPSCREW_AGENT_URL")).rejects.toThrow(/403/);
    },
  );

  it("reads every page of secrets, also when the server's pages are short", async () => {
    const remote = parseForgejoRemote("https://codeberg.org/alice/demo.git");
    if (!remote) throw new Error("expected Forgejo remote");
    const pages = [["A", "B"], ["C", "OPSCREW_RECOVERY_KEY"], []];
    let endless = false;
    const { fetch } = makeFakeFetch((req) => {
      const page = Number(new URL(req.url).searchParams.get("page"));
      const names = endless ? [`A${page}`, `B${page}`] : (pages[page - 1] ?? []);
      return { status: 200, body: names.map((name) => ({ name })) };
    });
    const { client } = forgejoDefinition.createConnector({
      token: forgejoToken,
      host: remote.host,
      fetch,
    });
    if (!client) throw new Error("expected a client");
    expect(await client.secretExists(remote, "OPSCREW_RECOVERY_KEY")).toBe(true);
    expect(await client.secretExists(remote, "MISSING", { sure: true })).toBe(false);
    endless = true;
    expect(await client.secretExists(remote, "MISSING")).toBe(false);
    await expect(client.secretExists(remote, "MISSING", { sure: true })).rejects.toMatchObject({
      message: expect.stringContaining("can't tell whether MISSING is there"),
    });
  });

  it("handles Gitea POST registration-token, dispatch query return_run_details, and tasks fallback", async () => {
    const remote = parseGiteaRemote("https://gitea.com/bob/app.git");
    if (!remote) throw new Error("expected Gitea remote");
    const { fetch, requests } = makeFakeFetch((req) => {
      if (req.method === "POST" && req.url.endsWith("/actions/runners/registration-token")) {
        return { status: 200, body: { token: "gt-reg-token" } };
      }
      if (
        req.method === "POST" &&
        req.url.includes("/actions/workflows/opscrew-deploy.yml/dispatches?return_run_details=true")
      ) {
        return {
          status: 200,
          body: {
            workflow_run_id: 99,
            run_url: "https://gitea.com/api/v1/repos/bob/app/actions/runs/99",
            html_url: "https://gitea.com/bob/app/actions/runs/99",
          },
        };
      }
      if (req.method === "GET" && req.url.includes("/actions/runs")) {
        return { status: 404, body: { message: "not supported" } };
      }
      if (req.method === "GET" && req.url.includes("/actions/tasks")) {
        return {
          status: 200,
          body: {
            total_count: 1,
            workflow_runs: [
              {
                id: 99,
                status: "running",
                head_branch: "main",
                head_sha: "def456",
                created_at: "2026-11-26T11:00:00Z",
                url: "https://gitea.com/bob/app/actions/runs/99",
              },
            ],
          },
        };
      }
      if (req.method === "GET" && req.url.includes("/actions/runners")) {
        const runners = {
          "1": [
            { id: 5, name: "srv-1", status: "idle", busy: false, labels: ["opscrew-app-prod"] },
          ],
          "2": [{ id: 6, name: "srv-2", status: "offline", busy: false, labels: [] }],
        }[new URL(req.url).searchParams.get("page") ?? ""];
        return { status: 200, body: { total_count: 2, runners: runners ?? [] } };
      }
      return { status: 404 };
    });

    const client = giteaDefinition.createConnector({
      token: giteaToken,
      host: "gitea.com",
      fetch,
    }).client;
    if (!client) throw new Error("expected Gitea client");

    const reg = await client.createRunnerToken(remote);
    expect(reg.token).toBe("gt-reg-token");
    expect(
      requests.find((r) => r.url.endsWith("/actions/runners/registration-token"))?.method,
    ).toBe("POST");

    const dispatched = await client.triggerPipeline(remote, {
      ref: "main",
      workflowFile: ".gitea/workflows/opscrew-deploy.yml",
    });
    expect(dispatched).toEqual({
      id: 99,
      status: "queued",
      url: "https://gitea.com/bob/app/actions/runs/99",
      ref: "main",
    });

    const runs = await client.listPipelineRuns(remote, { ref: "main", limit: 5 });
    expect(runs[0]).toMatchObject({ id: 99, status: "running", sha: "def456" });

    const runners = await client.listRunners(remote);
    expect(runners).toEqual([
      { id: 5, name: "srv-1", online: true, busy: false, labels: ["opscrew-app-prod"] },
      { id: 6, name: "srv-2", online: false, busy: false, labels: [] },
    ]);
  });

  it("refuses calls whose remote.host differs from the client's configured host without sending requests", async () => {
    const { fetch, requests } = makeFakeFetch(() => ({ status: 200, body: {} }));
    const client = forgejoDefinition.createConnector({
      token: forgejoToken,
      host: "codeberg.org",
      fetch,
    }).client;
    if (!client) throw new Error("expected Forgejo client");

    const otherRemote = parseForgejoRemote("https://forgejo.example.internal/team/app.git");
    if (!otherRemote) throw new Error("expected self-hosted Forgejo remote");

    await expect(client.getRepo(otherRemote)).rejects.toMatchObject({
      code: "PHASE_PRECONDITION",
    } satisfies Partial<OpsCrewError>);
    await expect(client.setSecret(otherRemote, "OPSCREW_HOST", "1.2.3.4")).rejects.toMatchObject({
      code: "PHASE_PRECONDITION",
    } satisfies Partial<OpsCrewError>);
    expect(requests).toEqual([]);
  });

  it("wraps unexpected API payloads as redacted OpsCrewError PROVIDER_ERROR instead of ZodError", async () => {
    const { fetch } = makeFakeFetch((req) => {
      if (req.url.endsWith("/api/v1/user")) {
        return { status: 200, body: { unexpected: true } };
      }
      if (req.url.endsWith("/repos/alice/demo")) {
        return { status: 200, body: { id: "not-a-number" } };
      }
      return { status: 404 };
    });
    const client = forgejoDefinition.createConnector({
      token: forgejoToken,
      host: "codeberg.org",
      fetch,
    }).client;
    if (!client) throw new Error("expected Forgejo client");

    await expect(client.whoAmI()).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof OpsCrewError &&
        err.code === "PROVIDER_ERROR" &&
        err.message.includes("unexpected user response"),
    );

    const remote = parseForgejoRemote("https://codeberg.org/alice/demo.git");
    if (!remote) throw new Error("expected Forgejo remote");
    await expect(client.getRepo(remote)).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof OpsCrewError &&
        err.code === "PROVIDER_ERROR" &&
        err.message.includes("unexpected repository response"),
    );
  });
});

describe("a secret at the cut of an error text", () => {
  it("is masked before the text is shortened", async () => {
    const secret = fakeSecret("github-token", "cut");
    const text = `${"-".repeat(187)} ${secret} end`;
    const client = forgejoDefinition.createConnector({
      token: fakeSecret("forgejo-token", "cut"),
      host: "codeberg.org",
      fetch: async () => new Response(text, { status: 500 }),
    }).client;
    const error = await client?.whoAmI().catch((e: unknown) => e);
    expect(error).toBeInstanceOf(OpsCrewError);
    expect((error as OpsCrewError).message).toContain("[REDACTED");
    expect((error as OpsCrewError).message).not.toContain("ghp_");
  });
});

describe("the jobs of a run (#775)", () => {
  it("are read from Forgejo's list and every page of Gitea's", async () => {
    const jobs = (definition: typeof forgejoDefinition, url: string, pages: unknown[]) => {
      const remote = (definition === forgejoDefinition ? parseForgejoRemote : parseGiteaRemote)(
        url,
      );
      if (!remote) throw new Error("expected a remote");
      const { fetch } = makeFakeFetch((req) => {
        const asked = new URL(req.url);
        if (!asked.pathname.endsWith("/actions/runs/7/jobs")) return { status: 404 };
        const page = Number(asked.searchParams.get("page"));
        return { status: 200, body: pages[Math.min(page, pages.length) - 1] };
      });
      const token = fakeSecret("gitea-token");
      const { client } = definition.createConnector({ token, host: remote.host, fetch });
      return client?.listPipelineJobs?.(remote, 7);
    };
    expect(
      await jobs(forgejoDefinition, "https://codeberg.org/alice/app.git", [
        [
          { id: 1, name: "Build the image", status: "success" },
          { id: 2, name: "Deploy to the server", status: "skipped" },
        ],
      ]),
    ).toEqual([
      { name: "Build the image", status: "success" },
      { name: "Deploy to the server", status: "skipped" },
    ]);
    expect(
      await jobs(giteaDefinition, "https://gitea.com/bob/app.git", [
        {
          total_count: 2,
          jobs: [{ id: 1, name: "a", status: "completed", conclusion: "failure" }],
        },
        { total_count: 2, jobs: [{ id: 2, name: "b", status: "in_progress", conclusion: "" }] },
        { total_count: 2, jobs: null },
      ]),
    ).toEqual([
      { name: "a", status: "failed" },
      { name: "b", status: "running" },
    ]);
  });
});

describe("Gitea's runs of one workflow", () => {
  it("are found by the path Gitea gives them, which ends with the ref", async () => {
    const remote = parseGiteaRemote("https://gitea.com/bob/app.git");
    if (!remote) throw new Error("expected Gitea remote");
    const run = (id: number, path: string) => ({ id, status: "in_progress", path });
    const { fetch } = makeFakeFetch(() => ({
      status: 200,
      body: {
        workflow_runs: [
          run(1, "tests.yml@refs/heads/main"),
          run(2, "opscrew-deploy.yml@refs/heads/main"),
        ],
      },
    }));
    const client = giteaDefinition.createConnector({
      token: fakeSecret("gitea-token", "runs"),
      fetch,
    }).client;
    const runs = await client?.listPipelineRuns(remote, {
      workflowFile: ".gitea/workflows/opscrew-deploy.yml",
    });
    expect(runs?.map(({ id }) => id)).toEqual([2]);
  });
});
