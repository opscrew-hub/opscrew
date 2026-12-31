import { existsSync } from "node:fs";
import { readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { gitBasicAuth } from "@opscrew/connector-github";
import type { ApprovalRequest } from "@opscrew/contracts";
import { fakeSecret } from "@opscrew/core/testing";
import { afterEach, describe, expect, it } from "vitest";
import { createTestPhaseDeps, forbiddenFetch, ScriptedApprovalHandler } from "../testing/deps";
import { FakeGitHost, type FakePlatform } from "./__fixtures__/host";
import { type TestFolder, testFolder } from "./__fixtures__/repo";
import { isPublishRequest, type PublishOptions, publishProject } from "./run";

let folder: TestFolder;
afterEach(async () => {
  if (folder) await rm(folder.outside, { recursive: true, force: true, maxRetries: 5 });
});

const FILES = {
  "package.json": "{}\n",
  "src/index.ts": "export {};\n",
  "src/čaj.txt": "tea\n",
  ".gitignore": "node_modules/\n",
};
const NAME = "Moja-aplikacija-s";
const TOKEN = fakeSecret("generic-password", "publish");
const VARIABLES: Record<FakePlatform, string> = {
  github: "GITHUB_TOKEN",
  gitlab: "GITLAB_TOKEN",
  forgejo: "FORGEJO_TOKEN",
  gitea: "GITEA_TOKEN",
};

interface Run {
  host: FakeGitHost;
  approvals?: ScriptedApprovalHandler;
  options?: Partial<PublishOptions>;
  env?: Record<string, string>;
}

async function start(files: Record<string, string> = FILES, platform: FakePlatform = "github") {
  folder = await testFolder(files);
  const host = new FakeGitHost(platform, folder);
  return { host, platform };
}

async function publish(platform: FakePlatform, { host, approvals, options, env }: Run) {
  const handler = approvals ?? new ScriptedApprovalHandler();
  const deps = await createTestPhaseDeps({
    root: folder.root,
    env: { ...folder.env, [VARIABLES[platform]]: TOKEN, ...env },
    runner: host.runner,
    fetch: host.fetch,
    approvalHandler: handler,
  });
  const result = await publishProject(deps, { to: platform, ...options }).catch(
    (error: Error & { code: string; hint: string }) => error,
  );
  const failed = result instanceof Error;
  // The token reaches nothing but the environment of the commands that talk to the host.
  const seen = JSON.stringify([
    host.commands.map(({ args }) => args),
    deps.audit.entries,
    handler.requests,
    deps.reporter.text(),
    failed ? [result.message, result.hint] : result,
  ]);
  for (const secret of [TOKEN, gitBasicAuth(TOKEN)]) {
    expect(seen).not.toContain(secret);
    const config = join(folder.root, ".git", "config");
    if (existsSync(config)) expect(await readFile(config, "utf8")).not.toContain(secret);
  }
  return {
    result: failed ? undefined : result,
    error: failed ? (result as Error & { code: string; hint: string }) : undefined,
    requests: handler.requests,
    text: deps.reporter.text(),
  };
}

/** What the destination and the folder hold in the end. */
async function state(host: FakeGitHost, path = `ana/${NAME}`) {
  const bare = host.bare(path);
  return {
    branches: await folder.git([`--git-dir=${bare}`, "for-each-ref", "--format=%(refname)"]),
    atHead:
      (await folder.git([`--git-dir=${bare}`, "rev-parse", "refs/heads/main"])) ===
      (await folder.git(["rev-parse", "HEAD"])),
    commits: await folder.git([`--git-dir=${bare}`, "rev-list", "--count", "refs/heads/main"]),
    files: (
      await folder.git([
        `--git-dir=${bare}`,
        "ls-tree",
        "-r",
        "-z",
        "--name-only",
        "refs/heads/main",
      ])
    )
      .split("\0")
      .filter(Boolean),
    origin: await folder.git(["remote", "get-url", "origin"]),
  };
}

const expected = (host: FakeGitHost) => ({
  branches: "refs/heads/main",
  atHead: true,
  commits: "1",
  files: [".gitignore", "package.json", "src/index.ts", "src/čaj.txt"],
  origin: `https://${host.host}/ana/${NAME}.git`,
});

const details = (requests: ApprovalRequest[]) => requests[0]?.details ?? "";

describe("publishProject", () => {
  it.each(["github", "gitlab", "forgejo", "gitea"] as const)(
    "%s: one approval, one repository and one push; a second run changes nothing",
    async (platform) => {
      const { host } = await start({ ...FILES, ".env": "A=1\n" }, platform);
      const first = await publish(platform, { host });
      expect(first.error).toBeUndefined();
      expect(first.result).toMatchObject({ changed: true, branch: "main" });
      expect(first.requests).toHaveLength(1);
      expect(host.changes).toEqual([platform === "gitlab" ? "POST /projects" : "POST /user/repos"]);
      expect(host.pushes).toHaveLength(1);
      expect(host.pushes.flat().join(" ")).not.toMatch(/--force|(?:^| )-f(?: |$)|\+/);
      expect(await state(host)).toEqual(expected(host));

      const second = await publish(platform, { host });
      expect(second.result).toMatchObject({ changed: false });
      expect(second.requests).toEqual([]);
      expect(second.text).toContain("Nothing was changed.");
      expect(host.changes).toHaveLength(1);
      expect(host.pushes).toHaveLength(1);
    },
  );

  it("shows where it goes and every file, and is approved only by its hash", async () => {
    const { host } = await start({ ...FILES, ".env": "A=1\n", ".opscrew/x/y.json": "{}" });
    const { requests } = await publish("github", { host });
    const text = details(requests);
    for (const line of [
      "- Host: github.com",
      "- Owner: ana",
      `- Repository: ${NAME} (private)`,
      "- Branch: main",
      "1 commit, never forced",
      "  (top folder): .gitignore, package.json",
      "  src/: index.ts, čaj.txt",
      "  .env: a .env file",
      "  .opscrew/: OpsCrew's own folder",
    ]) {
      expect(text).toContain(line);
    }
    expect(text).not.toContain("y.json");
    const request = requests[0] as ApprovalRequest;
    expect(isPublishRequest(request)).toBe(true);
    expect(isPublishRequest({ ...request, planHash: "0".repeat(64) })).toBe(false);
    expect(isPublishRequest({ ...request, title: "Run something" })).toBe(false);
    expect(isPublishRequest({ ...request, allowDestroy: true })).toBe(false);
  });

  it("changes nothing without the approval", async () => {
    const { host } = await start();
    const { error } = await publish("github", {
      host,
      approvals: new ScriptedApprovalHandler([false]),
    });
    expect(error).toMatchObject({ code: "APPROVAL_REFUSED" });
    expect(error?.hint).toMatch(/--approve [0-9a-f]{64}/);
    expect(host.changes).toEqual([]);
    expect(host.pushes).toEqual([]);
    expect(existsSync(join(folder.root, ".git"))).toBe(false);
  });

  it.each([
    ["a file", () => folder.write({ "new.txt": "x" })],
    ["the repository", (host: FakeGitHost) => host.add(`ana/${NAME}`)],
  ])("creates nothing when %s changed after the approval", async (_what, change) => {
    const { host } = await start();
    const approvals = new ScriptedApprovalHandler();
    const ask = approvals.request.bind(approvals);
    approvals.request = async (request) => {
      const decision = await ask(request);
      await change(host);
      return decision;
    };
    const { error } = await publish("github", { host, approvals });
    expect(error).toMatchObject({ code: "PLAN_NOT_APPROVED" });
    expect(host.changes).toEqual([]);
    expect(host.pushes).toEqual([]);
    expect(existsSync(join(folder.root, ".git"))).toBe(false);
  });

  it.each(["update-ref", "create", "push", "remote"])(
    "finishes on the next run when the first stopped right after %s",
    async (step) => {
      const { host } = await start();
      host.failAfter = step;
      const first = await publish("github", { host });
      expect(first.error).toBeDefined();
      host.failAfter = undefined;
      const second = await publish("github", { host });
      expect(second.error).toBeUndefined();
      expect(second.result?.changed).toBe(step !== "remote");
      expect(await state(host)).toEqual(expected(host));
      expect(host.changes).toHaveLength(1);
      expect((await publish("github", { host })).result?.changed).toBe(false);
    },
  );

  it("says what was done and how to go on when a step fails", async () => {
    const { host } = await start({ ...FILES, ".github/workflows/a.yml": "on: push\n" });
    host.pushRefusal =
      "refusing to allow a Personal Access Token to create or update workflow `.github/workflows/a.yml` without `workflow` scope";
    const { error } = await publish("github", { host });
    expect(error?.message).toMatch(/no workflow permission.*the first commit was made and the rep/);
    expect(error?.hint).toMatch(/workflow scope.*run the same command again/);
  });

  it("says that the folder became a repository when the first commit fails", async () => {
    const { host } = await start();
    host.failAfter = "commit-tree";
    const { error } = await publish("github", { host });
    expect(error?.message).toContain("this folder became a Git repository, with a .git folder");
    expect(existsSync(join(folder.root, ".git"))).toBe(true);
    host.failAfter = undefined;
    expect((await publish("github", { host })).error).toBeUndefined();
    expect(await state(host)).toEqual(expected(host));
  });

  it("names the committed files the ignore rules leave out now, many of them by folder", async () => {
    const { host } = await start({});
    await folder.git(["init", "-q"]);
    const old = await folder.commit("one", { ...FILES, "notes/private.txt": "x\n" });
    await folder.git(["rm", "-q", "notes/private.txt"]);
    await folder.commit("two", { ".gitignore": "notes/\ndist/\n" });
    const one = await publish("github", { host, approvals: new ScriptedApprovalHandler([false]) });
    expect(details(one.requests)).toMatch(/although your ignore rules leave them out now/);
    expect(details(one.requests)).toContain(`  notes/private.txt: commit ${old.slice(0, 12)}`);

    const built = await folder.commit(
      "three",
      Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`dist/${i}/x.js`, `${i}\n`])),
    );
    const { requests, error } = await publish("github", { host });
    expect(error).toBeUndefined();
    const text = details(requests);
    expect(text).toContain(`  dist/: 30 files, the first in commit ${built.slice(0, 12)}`);
    expect(text).toContain(`  notes/: 1 file, the first in commit ${old.slice(0, 12)}`);
  });

  it("stops before any change on a key in an old commit (SC-10203)", async () => {
    const { host } = await start({});
    await folder.git(["init", "-q"]);
    const key = fakeSecret("github-token");
    await folder.commit("one", { "a.txt": `token = "${key}"\n` });
    await folder.commit("two", { "a.txt": "clean\n" });
    const { error, requests } = await publish("github", { host });
    expect(error?.message).toMatch(/a\.txt, commit [0-9a-f]{12}: /);
    expect(error?.message).not.toContain(key);
    expect(requests).toEqual([]);
    expect(host.changes).toEqual([]);
  });

  it("pushes only what a related repository lacks, and refuses any other", async () => {
    const { host } = await start({});
    await folder.git(["init", "-q"]);
    await folder.commit("one", FILES);
    const bare = await host.add(`ana/${NAME}`);
    await folder.git(["push", "-q", bare, "main"]);
    await folder.commit("two", { "b.txt": "b" });
    await folder.write({ "b.txt": "changed" });
    const { requests, error } = await publish("github", { host });
    expect(error).toBeUndefined();
    expect(details(requests)).toContain("1 commit, never forced");
    expect(details(requests)).toContain("1 file with changes you haven't committed");
    expect(await state(host)).toMatchObject({ atHead: true, commits: "2" });
    expect(host.changes).toEqual([]);

    // The destination has a commit this folder doesn't.
    await folder.git(["reset", "-q", "--hard", "HEAD~1"]);
    await folder.git(["remote", "remove", "origin"]);
    const pushes = host.pushes.length;
    const behind = await publish("github", { host });
    expect(behind.error?.message).toMatch(/holds commits this folder doesn't have.*Nothing was ch/);
    await folder.git(["switch", "-q", "-c", "other"]);
    expect((await publish("github", { host })).error?.message).toMatch(/has no branch other/);
    expect(host.pushes).toHaveLength(pushes);
  });

  it("refuses a repository that isn't private, and pushes nothing to one made public", async () => {
    const { host } = await start(FILES, "gitlab");
    await host.add(`ana/${NAME}`, "internal");
    const { error, requests } = await publish("gitlab", { host });
    expect(error?.message).toMatch(/isn't private/);
    expect(requests).toEqual([]);
    host.createdVisibility = "public";
    const made = await publish("gitlab", { host, options: { name: "other" } });
    expect(made.error?.message).toMatch(/but not as private, so nothing was pushed/);
    expect(host.pushes).toEqual([]);
  });

  it("creates in an organisation, on the host and under the name it is given", async () => {
    const { host } = await start(FILES, "gitea");
    const { result } = await publish("gitea", { host, options: { owner: "acme", name: "shop" } });
    expect(host.changes).toEqual(["POST /orgs/acme/repos"]);
    expect(result?.url).toBe("https://gitea.com/acme/shop.git");
    expect(result?.nextSteps.join(" ")).toMatch(/opscrew scan.*opscrew analyze/);
  });

  it("keeps an origin that leads there over SSH, and refuses any other before a change", async () => {
    const { host } = await start({});
    await folder.git(["init", "-q"]);
    await folder.commit("one", FILES);
    const user = "someone";
    await folder.git(["remote", "add", "origin", `https://${user}:pw@example.com/a/b.git`]);
    const other = await publish("github", { host });
    expect(other.error?.message).toContain("https://example.com/a/b.git");
    expect(other.error?.message).not.toContain("pw@");
    expect(other.error?.hint).toContain("git remote rename origin old-origin");
    expect(other.requests).toEqual([]);

    await folder.git(["remote", "set-url", "origin", `http://github.com/ana/${NAME}.git`]);
    const http = await publish("github", { host });
    expect(http.error?.message).toMatch(/not https:\/\/github\.com\/.*never publishes over http/);
    expect(http.error?.hint).toContain("git remote rename origin old-origin");
    expect(http.requests).toEqual([]);

    const ssh = `git@github.com:Ana/${NAME}.git`;
    await folder.git(["remote", "set-url", "origin", ssh]);
    expect((await publish("github", { host })).result?.changed).toBe(true);
    expect(await folder.git(["remote", "get-url", "origin"])).toBe(ssh);
  });

  it("refuses what it can't publish to before any request", async () => {
    await start();
    const deps = await createTestPhaseDeps({
      root: folder.root,
      env: { ...folder.env, GITHUB_TOKEN: TOKEN, GITLAB_TOKEN: TOKEN },
      fetch: forbiddenFetch,
    });
    const run = (options: PublishOptions) => publishProject(deps, options);
    await expect(run({ to: "bitbucket" })).rejects.toMatchObject({
      message: expect.stringMatching(/can't publish to Bitbucket.*Nothing was changed/),
      hint: expect.stringContaining("--to github, --to gitlab, --to forgejo or --to gitea"),
    });
    await expect(run({ to: "sourceforge" })).rejects.toMatchObject({ code: "INVALID_INPUT" });
    for (const host of ["http://git.example.com", "a b", "git.example.com/x", "-x", "evil@h.com"]) {
      await expect(run({ to: "gitlab", host })).rejects.toThrow(/is not a host/);
    }
    for (const host of ["notgithub.com", "git.example.com"]) {
      await expect(run({ to: "github", host })).rejects.toThrow(/can't publish to/);
    }
    for (const name of ["", "a/b", "-x", "x.git", ".."]) {
      await expect(run({ to: "github", name })).rejects.toThrow(/name/);
    }
    await expect(run({ to: "github", owner: "../x" })).rejects.toThrow(/an owner/);
    await expect(run({ to: "gitea" })).rejects.toMatchObject({
      code: "CREDENTIALS_MISSING",
      hint: expect.stringContaining("opscrew credentials set GITEA_TOKEN"),
    });
  });

  it("sends a self-hosted platform's token to that host only", async () => {
    await start();
    const asked: string[] = [];
    const deps = await createTestPhaseDeps({
      root: folder.root,
      env: { ...folder.env, GITLAB_TOKEN: TOKEN, GITLAB_HOST: "https://git.example.com/" },
      fetch: async (input) => {
        asked.push(new URL(String(input)).host);
        return new Response("{}", { status: 401 });
      },
    });
    await expect(publishProject(deps, { to: "gitlab" })).rejects.toThrow();
    expect(new Set(asked)).toEqual(new Set(["git.example.com"]));
    // A host the user typed is one they said the token is for.
    asked.length = 0;
    const host = "git.example.org";
    await expect(publishProject(deps, { to: "gitlab", host })).rejects.toThrow();
    expect(new Set(asked)).toEqual(new Set([host]));
  });
});
