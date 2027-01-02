import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CommandOptions } from "@opscrew/contracts";
import { fakeFetch, fakeSecret, fakeToken } from "@opscrew/core/testing";
import { describe, expect, it } from "vitest";
import {
  definition,
  GitLabClient,
  gitlabContainerImage,
  isGitLabMaskable,
  parseGitLabRemote,
  resolveGitLabToken,
} from "./index";

describe("@opscrew/git-gitlab remote & image parsing", () => {
  it("has a token sample its pattern matches exactly once, filled", () => {
    const [rule] = definition.credentials.tokenRules;
    if (!rule) throw new Error("expected a token rule");
    expect(rule.id).toBe("gitlab-token");
    expect([...`token: ${fakeToken(rule.sample)}`.matchAll(rule.pattern)]).toHaveLength(1);
  });

  it("parses gitlab.com HTTPS, SSH, SCP-like URLs including nested subgroups", () => {
    expect(parseGitLabRemote("https://gitlab.com/acme/shop.git")).toEqual({
      host: "gitlab.com",
      owner: "acme",
      repo: "shop",
      fullPath: "acme/shop",
    });
    expect(parseGitLabRemote("git@gitlab.com:acme/platform/payments/shop.git")).toEqual({
      host: "gitlab.com",
      owner: "acme/platform/payments",
      repo: "shop",
      fullPath: "acme/platform/payments/shop",
    });
  });

  it("recognises self-managed GitLab hosts by hostname, GITLAB_HOST, or OPSCREW_GIT_PLATFORM", () => {
    expect(parseGitLabRemote("https://gitlab.company.internal/team/api.git")?.host).toBe(
      "gitlab.company.internal",
    );
    expect(
      parseGitLabRemote("git@code.company.com:team/api.git", {
        GITLAB_HOST: "https://code.company.com/",
      })?.host,
    ).toBe("code.company.com");
    expect(
      parseGitLabRemote("https://git.corp.local/team/api.git", {
        OPSCREW_GIT_PLATFORM: "gitlab",
      })?.fullPath,
    ).toBe("team/api");
    expect(parseGitLabRemote("https://github.com/acme/shop.git")).toBeUndefined();
  });

  it("keeps the port of a web address and drops SSH's", () => {
    const env = { GITLAB_HOST: "code.example.com:8443" };
    expect(parseGitLabRemote("https://code.example.com:8443/team/api.git", env)?.host).toBe(
      "code.example.com:8443",
    );
    expect(parseGitLabRemote("https://gitlab.example.com:8443/team/api.git")?.host).toBe(
      "gitlab.example.com:8443",
    );
    expect(parseGitLabRemote("ssh://git@altssh.gitlab.com:443/team/api.git")).toMatchObject({
      host: "gitlab.com",
      fullPath: "team/api",
    });
    expect(parseGitLabRemote("ssh://git@gitlab.example.com:2222/team/api.git")?.host).toBe(
      "gitlab.example.com",
    );
    expect(
      parseGitLabRemote("https://code.example.com:8443/team/api.git", {
        GITLAB_HOST: "code.example.com",
      })?.fullPath,
    ).toBe("team/api");
    expect(gitlabContainerImage({ host: "gitlab.example.com:8443", fullPath: "team/api" })).toBe(
      "registry.gitlab.example.com/team/api",
    );
  });

  it("gives an origin that isn't https the port of GITLAB_HOST for the same host", () => {
    const env = { GITLAB_HOST: "https://code.example.com:8443" };
    for (const url of [
      "git@code.example.com:team/api.git",
      "ssh://git@code.example.com:2222/team/api.git",
      "http://code.example.com:8080/team/api.git",
    ]) {
      expect(parseGitLabRemote(url, env)?.host, url).toBe("code.example.com:8443");
    }
    expect(parseGitLabRemote("git@gitlab.example.com:team/api.git", env)?.host).toBe(
      "gitlab.example.com",
    );
    expect(parseGitLabRemote("http://gitlab.example.com:8080/team/api.git")?.host).toBe(
      "gitlab.example.com",
    );
  });

  it("computes lower-case GitLab Container Registry image names", () => {
    expect(gitlabContainerImage({ host: "gitlab.com", fullPath: "Acme/Team/Shop" })).toBe(
      "registry.gitlab.com/acme/team/shop",
    );
    expect(gitlabContainerImage({ host: "gitlab.corp.com", fullPath: "Acme/Shop" }, "admin")).toBe(
      "registry.gitlab.corp.com/acme/shop/admin",
    );
    expect(
      gitlabContainerImage(
        { host: "gitlab.corp.com", fullPath: "Acme/Shop" },
        undefined,
        "reg.corp.com",
      ),
    ).toBe("reg.corp.com/acme/shop");
  });
});

describe("resolveGitLabToken", () => {
  const cloud = fakeSecret("gitlab-token", "glab-cloud");
  const own = fakeSecret("gitlab-token", "glab-own");
  const heading = (host: string) => `\u001b[1m${host}\u001b[m\n`;

  /** `glab auth status` printing `output`, and what it was asked. */
  async function withGlab(output: string, host: string | undefined, env = {}) {
    const dir = await mkdtemp(join(tmpdir(), "opscrew-glab-"));
    try {
      for (const name of ["glab", "glab.exe"]) {
        await writeFile(join(dir, name), "");
        await chmod(join(dir, name), 0o755);
      }
      const asked: { args: readonly string[]; env: CommandOptions["env"] }[] = [];
      const token = await resolveGitLabToken(
        { PATH: dir, PATHEXT: ".EXE", ...env },
        {
          run: async (_, args, options) => {
            asked.push({ args, env: options?.env });
            return { exitCode: 0, stdout: "", stderr: output };
          },
        },
        host,
      );
      return { token, asked };
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }

  it("takes the token glab keeps for the host, in each wording, and asks for that host", async () => {
    const both = `${heading("gitlab.com")}  ✓ Logged in to gitlab.com as ana\n  ✓ Token: ${cloud}\n${heading("git.example.com")}  ✓ Token found in configuration file (plaintext): ${own}\n`;
    const { token, asked } = await withGlab(both, "git.example.com", {
      OAUTH_TOKEN: cloud,
    });
    expect(token).toBe(own);
    expect(asked[0]?.args).toEqual(["auth", "status", "--hostname", "git.example.com", "-t"]);
    // glab would give the environment's token for every host.
    expect(asked[0]?.env?.OAUTH_TOKEN).toBeUndefined();
    expect((await withGlab(both, undefined)).token).toBe(cloud);
    const between = `${heading("gitlab.com")}  ✓ Token found: ${cloud}\n`;
    expect((await withGlab(between, "gitlab.com")).token).toBe(cloud);
  });

  it("takes no other host's token, and none that is hidden", async () => {
    const other = `${heading("gitlab.com")}  ✓ Token: ${cloud}\n`;
    expect((await withGlab(other, "gitlab.example.com")).token).toBeUndefined();
    expect((await withGlab(`  ✓ Token: ${cloud}\n`, "gitlab.com")).token).toBeUndefined();
    const hidden = `${heading("gitlab.com")}  ✓ Token: **************************\n`;
    expect((await withGlab(hidden, "gitlab.com")).token).toBeUndefined();
  });

  it("gives GITLAB_TOKEN only for gitlab.com and the user's own host", async () => {
    const runner = { run: () => Promise.reject(new Error("not asked")) };
    const env = { GITLAB_TOKEN: cloud };
    expect(await resolveGitLabToken(env, runner, "gitlab.com")).toBe(cloud);
    await expect(resolveGitLabToken(env, runner, "gitlab.example.com")).rejects.toMatchObject({
      code: "CREDENTIALS_MISSING",
      hint: expect.stringContaining("GITLAB_HOST=gitlab.example.com"),
    });
    const named = { ...env, GITLAB_HOST: "gitlab.example.com" };
    expect(await resolveGitLabToken(named, runner, "gitlab.example.com")).toBe(cloud);
  });
});

describe("GitLabClient REST API v4", () => {
  const token = fakeSecret("gitlab-token", "gitlab-client-test");
  const parsedRemote = parseGitLabRemote("https://gitlab.com/acme/sub/shop.git");
  if (!parsedRemote) throw new Error("expected GitLab remote");
  const remote = parsedRemote;

  it("follows a redirect only within its own host", async () => {
    const base = "https://gitlab.com/api/v4";
    const moved = (location: string) => ({ status: 301, body: {}, headers: { location } });
    const within = fakeFetch(
      {
        "GET /projects/acme%2Fsub%2Fshop": moved("/api/v4/projects/42"),
        "GET /projects/42": {
          body: { id: 42, path_with_namespace: "acme/sub/shop", web_url: "https://gitlab.com/x" },
        },
      },
      { base },
    );
    const info = await new GitLabClient({ token, fetch: within.fetch }).getRepo(remote);
    expect(info.id).toBe(42);

    for (const location of [
      "https://other.example.com/api/v4/projects/42",
      "http://gitlab.com/api/v4/projects/42",
      "https://gitlab.com:8443/api/v4/projects/42",
    ]) {
      const away = fakeFetch({ "GET /projects/": moved(location) }, { base });
      await expect(
        new GitLabClient({ token, fetch: away.fetch }).getRepo(remote),
      ).rejects.toMatchObject({
        code: "PROVIDER_ERROR",
        message: expect.stringContaining("answered with a redirect"),
      });
      expect(away.calls).toHaveLength(1);
    }

    const write = fakeFetch({ "PUT /projects/": moved("/api/v4/projects/42") }, { base });
    await expect(
      new GitLabClient({ token, fetch: write.fetch }).restrictPipelineVariables(remote),
    ).rejects.toMatchObject({ code: "PROVIDER_ERROR" });
    expect(write.calls).toHaveLength(1);
  });

  it("lists a pipeline that is being cancelled as running until its jobs have ended", async () => {
    const list = fakeFetch(
      {
        "GET /projects/": {
          body: [
            { id: 2, status: "canceling", web_url: "https://gitlab.com/x/2" },
            { id: 1, status: "canceled", web_url: "https://gitlab.com/x/1" },
          ],
        },
      },
      { base: "https://gitlab.com/api/v4" },
    );
    const runs = await new GitLabClient({ token, fetch: list.fetch }).listPipelineRuns(remote);
    expect(runs.map(({ status }) => status)).toEqual(["running", "cancelled"]);
  });

  it("says where the project's images are, when GitLab does (#800)", async () => {
    const info = (more: Record<string, unknown>) =>
      new GitLabClient({
        token,
        fetch: fakeFetch(
          {
            "GET /projects/": {
              body: {
                id: 42,
                path_with_namespace: "acme/sub/shop",
                web_url: "https://gitlab.com/x",
                ...more,
              },
            },
          },
          { base: "https://gitlab.com/api/v4" },
        ).fetch,
      }).getRepo(remote);
    expect(
      await info({ container_registry_image_prefix: "gitlab.example.com:5050/acme/sub/shop" }),
    ).toMatchObject({ containerImage: "gitlab.example.com:5050/acme/sub/shop" });
    for (const none of [{}, { container_registry_image_prefix: null }]) {
      expect(await info(none)).not.toHaveProperty("containerImage");
    }
  });

  it("sends nothing to a host other than its own", async () => {
    const none = fakeFetch({});
    await expect(
      new GitLabClient({ token, fetch: none.fetch }).getRepo({
        ...remote,
        host: "gitlab.example.com",
      }),
    ).rejects.toMatchObject({ code: "PHASE_PRECONDITION" });
    expect(none.calls).toEqual([]);
  });

  it("lets no one override the project's variables with pipeline variables, or says plainly what it needs", async () => {
    const path = "PUT /projects/acme%2Fsub%2Fshop";
    const done = fakeFetch(
      {
        [path]: { body: { id: 42, ci_pipeline_variables_minimum_override_role: "no_one_allowed" } },
      },
      { base: "https://gitlab.com/api/v4" },
    );
    await new GitLabClient({ token, fetch: done.fetch }).restrictPipelineVariables(remote);
    expect(done.calls.map((c) => [c.method, c.path, c.body])).toEqual([
      [
        "PUT",
        "/projects/acme%2Fsub%2Fshop",
        {
          restrict_user_defined_variables: true,
          ci_pipeline_variables_minimum_override_role: "no_one_allowed",
        },
      ],
    ]);

    // 403 for a token without the role; 400 when the setting is locked to a role above it.
    for (const [status, message] of [
      [403, "403 Forbidden"],
      [400, "Changing the ci_pipeline_variables_minimum_override_role is not allowed"],
    ] as const) {
      const refused = fakeFetch(
        { [path]: { status, body: { message } } },
        { base: "https://gitlab.com/api/v4" },
      );
      await expect(
        new GitLabClient({ token, fetch: refused.fetch }).restrictPipelineVariables(remote),
      ).rejects.toMatchObject({
        code: "CREDENTIALS_INVALID",
        message: expect.stringContaining(
          "Settings > CI/CD > Variables > Minimum role to use pipeline variables",
        ),
        hint: expect.stringContaining("Maintainer"),
      });
    }

    // A GitLab without the setting (before 17.1) leaves it out of the reply, and GitLab 17.1 to
    // 17.7 ignore it while restrict_user_defined_variables stays off: both keep pipeline variables.
    for (const body of [
      { id: 42 },
      {
        id: 42,
        ci_pipeline_variables_minimum_override_role: "no_one_allowed",
        restrict_user_defined_variables: false,
      },
    ]) {
      const old = fakeFetch({ [path]: { body } }, { base: "https://gitlab.com/api/v4" });
      await expect(
        new GitLabClient({ token, fetch: old.fetch }).restrictPipelineVariables(remote),
      ).rejects.toMatchObject({
        code: "PROVIDER_ERROR",
        message: expect.stringContaining("17.11"),
      });
    }
  });

  it("names the smaller token a plan needs only where GitLab refused a read", async () => {
    const { fetch } = fakeFetch(
      {
        "GET /user": { status: 401, body: { message: "401 Unauthorized" } },
        "PUT /projects/acme%2Fsub%2Fshop/variables/DB_PASSWORD": { status: 403, body: {} },
      },
      { base: "https://gitlab.com/api/v4" },
    );
    const client = new GitLabClient({ token, fetch });
    await expect(client.whoAmI()).rejects.toMatchObject({
      hint: expect.stringMatching(/--plan-only.+read_api.+Reporter.+Everything else.+api scope/),
    });
    await expect(
      client.setSecret(remote, "DB_PASSWORD", fakeSecret("generic-password", "gitlab-db")),
    ).rejects.toMatchObject({ hint: expect.not.stringContaining("read_api") });
  });

  it("handles Free-tier protected environments gracefully and sets masked vs file variables", async () => {
    const { fetch, calls } = fakeFetch(
      {
        "GET /projects/acme%2Fsub%2Fshop/protected_environments": {
          status: 403,
          body: { message: "403 Forbidden" },
        },
        "PUT /projects/acme%2Fsub%2Fshop/variables/DEPLOY_SSH_KEY": { status: 404, body: {} },
        "PUT /projects/acme%2Fsub%2Fshop/variables/DB_PASSWORD": { status: 404, body: {} },
        "POST /projects/acme%2Fsub%2Fshop/variables": {
          status: 201,
          body: { key: "ok", value: "x" },
        },
      },
      { base: "https://gitlab.com/api/v4" },
    );
    const client = new GitLabClient({ token, fetch });

    const cap = await client.environmentCapability(remote);
    expect(cap.available).toBe(true);
    expect(cap.protectedAvailable).toBe(false);
    expect(cap.reason).toContain("GitLab Free");

    const sshKey = fakeSecret("private-key-pem", "gitlab-ssh");
    await client.setSecret(remote, "DEPLOY_SSH_KEY", sshKey, {
      environment: "production",
      protected: true,
    });
    const sshPost = calls.find(
      (c) => c.method === "POST" && (c.body as { key?: string })?.key === "DEPLOY_SSH_KEY",
    );
    expect(sshPost?.body).toMatchObject({
      key: "DEPLOY_SSH_KEY",
      variable_type: "file",
      masked: false,
      protected: true,
      raw: true,
      environment_scope: "production",
    });
    expect(String((sshPost?.body as { value?: string } | undefined)?.value).endsWith("\n")).toBe(
      true,
    );

    const dbPass = fakeSecret("generic-password", "gitlab-db");
    expect(isGitLabMaskable(dbPass)).toBe(true);
    await client.setSecret(remote, "DB_PASSWORD", dbPass, {
      environment: "production",
      protected: true,
    });
    const dbPost = calls.find(
      (c) => c.method === "POST" && (c.body as { key?: string })?.key === "DB_PASSWORD",
    );
    expect(dbPost?.body).toMatchObject({
      key: "DB_PASSWORD",
      variable_type: "env_var",
      masked: true,
      masked_and_hidden: true,
      protected: true,
      raw: true,
      environment_scope: "production",
    });
    // Multi-line file variables cannot be masked_and_hidden on GitLab.
    expect(
      (sshPost?.body as Record<string, unknown> | undefined)?.masked_and_hidden,
    ).toBeUndefined();
    // PUT update omits masked_and_hidden (GitLab forbids toggling hidden on update).
    const dbPut = calls.find(
      (c) => c.method === "PUT" && c.path.includes("/variables/DB_PASSWORD"),
    );
    expect(dbPut?.body).toMatchObject({
      key: "DB_PASSWORD",
      variable_type: "env_var",
      masked: true,
      protected: true,
      raw: true,
      environment_scope: "production",
    });
    expect((dbPut?.body as Record<string, unknown> | undefined)?.masked_and_hidden).toBeUndefined();
  });

  it("stores OPSCREW_RECOVERY_KEY as a masked, hidden, raw variable, reports masking/branch protection, and redacts secret values on error (#126 C2)", async () => {
    const ageKey = fakeSecret("age", "gitlab-recovery");
    expect(isGitLabMaskable(ageKey)).toBe(true);
    const { fetch, calls } = fakeFetch(
      {
        "GET /projects/acme%2Fsub%2Fshop/protected_environments": { status: 403, body: {} },
        "GET /projects/acme%2Fsub%2Fshop/repository/branches/main": {
          body: { name: "main", protected: true },
        },
        "GET /projects/acme%2Fsub%2Fshop/repository/branches/staging": {
          body: { name: "staging", protected: false },
        },
        "GET /projects/acme%2Fsub%2Fshop/repository/branches/release": {
          status: 404,
          body: { message: "404 Branch Not Found" },
        },
        "GET /projects/acme%2Fsub%2Fshop/protected_branches/release": {
          status: 200,
          body: { name: "release" },
        },
        "PUT /projects/acme%2Fsub%2Fshop/variables/OPSCREW_RECOVERY_KEY": { status: 404, body: {} },
        "PUT /projects/acme%2Fsub%2Fshop/variables/SHORT_VAR": { status: 404, body: {} },
        "PUT /projects/acme%2Fsub%2Fshop/variables/EXISTING_VAR": {
          status: 200,
          body: { key: "EXISTING_VAR" },
        },
        "POST /projects/acme%2Fsub%2Fshop/variables": {
          status: 201,
          body: { key: "OPSCREW_RECOVERY_KEY" },
        },
      },
      { base: "https://gitlab.com/api/v4" },
    );
    const client = new GitLabClient({ token, fetch });

    // Branch protection follows GitLab's branch protected field (and falls back to protected_branches when unpushed).
    expect((await client.environmentCapability(remote, { branch: "main" })).branchProtected).toBe(
      true,
    );
    expect(
      (await client.environmentCapability(remote, { branch: "staging" })).branchProtected,
    ).toBe(false);
    expect(
      (await client.environmentCapability(remote, { branch: "release" })).branchProtected,
    ).toBe(true);

    const recoveryRes = await client.setSecret(remote, "OPSCREW_RECOVERY_KEY", ageKey, {
      protected: true,
    });
    expect(recoveryRes).toEqual({ masked: true });
    const created = calls.find(
      (c) => c.method === "POST" && (c.body as { key?: string })?.key === "OPSCREW_RECOVERY_KEY",
    );
    expect(created?.body).toEqual({
      key: "OPSCREW_RECOVERY_KEY",
      value: ageKey,
      variable_type: "env_var",
      protected: true,
      masked: true,
      masked_and_hidden: true,
      raw: true,
      environment_scope: "*",
    });

    // Unmaskable single-line secret returns `{ masked: false }` so callers can warn.
    const unmaskedRes = await client.setSecret(remote, "SHORT_VAR", "has space", {
      environment: "staging",
      protected: false,
    });
    expect(unmaskedRes).toEqual({ masked: false });
    const unmaskedPost = calls.find(
      (c) => c.method === "POST" && (c.body as { key?: string })?.key === "SHORT_VAR",
    );
    expect(unmaskedPost?.body).toEqual({
      key: "SHORT_VAR",
      value: "has space",
      variable_type: "env_var",
      protected: false,
      masked: false,
      raw: true,
      environment_scope: "staging",
    });

    // Existing protected variable on an unprotected branch is turned unprotected again via PUT.
    await client.setSecret(remote, "EXISTING_VAR", "longenough1234", {
      environment: "staging",
      protected: false,
    });
    const updatedPut = calls.find(
      (c) => c.method === "PUT" && c.path.includes("/variables/EXISTING_VAR"),
    );
    expect(updatedPut?.body).toMatchObject({
      key: "EXISTING_VAR",
      protected: false,
      masked: true,
      environment_scope: "staging",
    });

    // If GitLab echoes the secret value in a 400 error, it is redacted before throwing.
    const leakedSecret = fakeSecret("generic-password", "gitlab-err-leak");
    const errFetch = fakeFetch(
      {
        "PUT /projects/acme%2Fsub%2Fshop/variables/MY_SECRET": {
          status: 400,
          body: { message: `Invalid value ${leakedSecret}` },
        },
      },
      { base: "https://gitlab.com/api/v4" },
    );
    await expect(
      new GitLabClient({ token, fetch: errFetch.fetch }).setSecret(
        remote,
        "MY_SECRET",
        leakedSecret,
      ),
    ).rejects.toSatisfy((error: unknown) => {
      const text = error instanceof Error ? error.message : String(error);
      return !text.includes(leakedSecret);
    });
  });

  it("reads a visible variable, and tells a missing one from a project it can't see", async () => {
    const path = "GET /projects/acme%2Fsub%2Fshop/variables/OPSCREW_AGENT_URL";
    const ask = (reply: { status?: number; body: unknown }) => {
      const { fetch } = fakeFetch({ [path]: reply }, { base: "https://gitlab.com/api/v4" });
      return new GitLabClient({ token, fetch });
    };
    const scope = { environment: "opscrew-production" };
    const read = (reply: { status?: number; body: unknown }) =>
      ask(reply).readVariable(remote, "OPSCREW_AGENT_URL", scope);
    const exists = (reply: { status?: number; body: unknown }) =>
      ask(reply).secretExists(remote, "OPSCREW_AGENT_URL", { ...scope, sure: true });

    const there = { body: { key: "OPSCREW_AGENT_URL", value: "wss://a.example.com" } };
    expect(await read(there)).toBe("wss://a.example.com");
    expect(await exists(there)).toBe(true);
    const missing = { status: 404, body: { message: "404 Variable Not Found" } };
    expect(await read(missing)).toBeUndefined();
    expect(await exists(missing)).toBe(false);
    const unseen = { status: 404, body: { message: "404 Project Not Found" } };
    await expect(read(unseen)).rejects.toMatchObject({ code: "PROVIDER_ERROR" });
    await expect(exists(unseen)).rejects.toThrow(/found no project acme\/sub\/shop/);
    await expect(
      read({ body: { key: "OPSCREW_AGENT_URL", value: null, hidden: true } }),
    ).rejects.toMatchObject({
      code: "PHASE_PRECONDITION",
      message: expect.stringContaining("GitLab hides the value"),
    });
  });

  it("doesn't count a project without a visibility as private", async () => {
    const { fetch } = fakeFetch(
      {
        "GET /projects/acme%2Fshop": {
          body: {
            id: 1,
            path_with_namespace: "acme/shop",
            web_url: "https://gitlab.com/acme/shop",
          },
        },
      },
      { base: "https://gitlab.com/api/v4" },
    );
    const info = await new GitLabClient({ token, fetch }).getRepo({
      host: "gitlab.com",
      owner: "acme",
      repo: "shop",
      fullPath: "acme/shop",
    });
    expect(info.private).toBe(false);
    expect(info.visibility).toBeUndefined();
  });

  it("creates merge requests, triggers pipelines, and creates glrt- project runners", async () => {
    const runnerToken = fakeSecret("gitlab-runner-token", "test-runner");
    const { fetch, calls } = fakeFetch(
      {
        "GET /user": { body: { username: "alice" } },
        "GET /projects/acme%2Fsub%2Fshop": {
          body: {
            id: 42,
            path_with_namespace: "acme/sub/shop",
            default_branch: "main",
            visibility: "private",
            web_url: "https://gitlab.com/acme/sub/shop",
          },
        },
        "POST /projects/acme%2Fsub%2Fshop/merge_requests": {
          status: 201,
          body: {
            iid: 7,
            web_url: "https://gitlab.com/acme/sub/shop/-/merge_requests/7",
            title: "Add OpsCrew deploy",
            source_branch: "opscrew/deploy-setup",
            target_branch: "main",
          },
        },
        "POST /projects/acme%2Fsub%2Fshop/pipeline": {
          status: 201,
          body: {
            id: 9001,
            status: "pending",
            web_url: "https://gitlab.com/acme/sub/shop/-/pipelines/9001",
            ref: "main",
            sha: "abc123",
          },
        },
        "POST /user/runners": {
          status: 201,
          body: { id: 555, token: runnerToken },
        },
      },
      { base: "https://gitlab.com/api/v4" },
    );

    const connector = definition.createConnector({ token, fetch });
    expect(await connector.verifyCredentials()).toEqual({
      ok: true,
      identity: "alice",
      message: "GitLab token works on gitlab.com (signed in as alice).",
    });
    const client = connector.client;
    if (!client) throw new Error("expected GitLab client");

    const mr = await client.createChangeRequest(remote, {
      title: "Add OpsCrew deploy",
      body: "Deploy pipeline",
      head: "opscrew/deploy-setup",
      base: "main",
    });
    expect(mr).toEqual({
      number: 7,
      url: "https://gitlab.com/acme/sub/shop/-/merge_requests/7",
      title: "Add OpsCrew deploy",
      head: "opscrew/deploy-setup",
      base: "main",
    });

    const run = await client.triggerPipeline(remote, {
      ref: "main",
      inputs: { mode: "rollback", target: "production", rollback_to: `sha256:${"b".repeat(64)}` },
    });
    expect(run).toMatchObject({ id: 9001, status: "queued", ref: "main" });
    // The pipeline's inputs (spec:inputs), never pipeline variables, which new GitLab.com projects
    // refuse by default (https://docs.gitlab.com/ci/variables/#restrict-pipeline-variables).
    const pipelineCalls = calls.filter((c) => c.path === "/projects/acme%2Fsub%2Fshop/pipeline");
    expect(pipelineCalls.map((c) => c.body)).toEqual([
      {
        ref: "main",
        inputs: { mode: "rollback", target: "production", rollback_to: `sha256:${"b".repeat(64)}` },
      },
    ]);
    await client.triggerPipeline(remote, { ref: "main" });
    expect(
      calls.filter((c) => c.path === "/projects/acme%2Fsub%2Fshop/pipeline").at(-1)?.body,
    ).toEqual({ ref: "main" });

    const createdRunner = await client.createRunnerToken(remote, {
      description: "shop-prod",
      labels: ["opscrew-shop-prod"],
    });
    expect(createdRunner).toEqual({ token: runnerToken, runnerId: 555 });
    const runnerCall = calls.find((c) => c.path === "/user/runners");
    expect(runnerCall?.body).toMatchObject({
      runner_type: "project_type",
      project_id: 42,
      tag_list: ["opscrew-shop-prod"],
      run_untagged: false,
      locked: true,
      access_level: "ref_protected",
    });
  });

  it("lists every page of a pipeline's jobs, each with its own result (#775)", async () => {
    const run = "GET /projects/acme%2Fsub%2Fshop/pipelines/7";
    const list = `${run}/jobs?per_page=100`;
    const { fetch } = fakeFetch(
      {
        [run]: { body: { id: 7, status: "success", web_url: "https://gitlab.com/p/7" } },
        [`${list}&page=1`]: {
          body: Array.from({ length: 100 }, (_, i) => ({ name: `test ${i}`, status: "success" })),
        },
        [`${list}&page=2`]: {
          body: [
            { name: "build", status: "success" },
            { name: "deploy", status: "manual" },
            { name: "deploy-web", status: "skipped" },
            { name: "deploy-api", status: "failed" },
            { name: "verify", status: "canceled" },
          ],
        },
      },
      { base: "https://gitlab.com/api/v4" },
    );
    const client = new GitLabClient({ token, fetch });
    expect((await client.getPipelineRun(remote, 7)).status).toBe("success");
    const jobs = await client.listPipelineJobs(remote, 7);
    expect(jobs).toHaveLength(105);
    expect(jobs.slice(100)).toEqual([
      { name: "build", status: "success" },
      { name: "deploy", status: "skipped" },
      { name: "deploy-web", status: "skipped" },
      { name: "deploy-api", status: "failed" },
      { name: "verify", status: "cancelled" },
    ]);
  });

  it("lists every page of the project's own runners, and says which one is busy", async () => {
    const runner = (id: number) => ({ id, description: `runner-${id}`, status: "offline" });
    const list = "GET /projects/acme%2Fsub%2Fshop/runners?type=project_type&per_page=100";
    const { fetch } = fakeFetch(
      {
        [`${list}&page=1`]: { body: Array.from({ length: 100 }, (_, i) => runner(i + 1)) },
        [`${list}&page=2`]: {
          body: [
            { id: 555, description: "shop-prod", online: true, job_execution_status: "active" },
          ],
        },
      },
      { base: "https://gitlab.com/api/v4" },
    );
    const runners = await new GitLabClient({ token, fetch }).listRunners(remote);
    expect(runners).toHaveLength(101);
    expect(runners.at(-1)).toEqual({
      id: 555,
      name: "shop-prod",
      online: true,
      busy: true,
      labels: [],
    });
  });
});

describe("the pipeline a command runs in", () => {
  it("is GitLab's, by the instance's own ids, and none where the variable is missing", () => {
    const own = (env: Record<string, string | undefined>) =>
      definition.runs?.ownId(env, { fullPath: "acme/shop" });
    expect(own({ CI_PIPELINE_ID: "812" })).toBe(812);
    // Another project's pipeline has an id of its own, which no list of this project holds.
    expect(own({ CI_PIPELINE_ID: "812", CI_PROJECT_PATH: "acme/other" })).toBe(812);
    expect(own({})).toBeUndefined();
    expect(own({ CI_PIPELINE_ID: "" })).toBeUndefined();
    expect(own({ BITBUCKET_BUILD_NUMBER: "812" })).toBeUndefined();
  });
});
