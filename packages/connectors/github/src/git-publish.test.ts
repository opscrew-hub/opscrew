import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CommandRunner } from "@opscrew/contracts";
import { NodeCommandRunner, Redactor } from "@opscrew/core";
import { fakeSecret } from "@opscrew/core/testing";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { authorizedGitEnv, GitClient, gitBasicAuth, isolatedGitEnv, plainGitEnv } from "./git";

const URL_AT_HOST = "https://git.example.com/ana/shop.git";
const TOKEN = fakeSecret("generic-password", "git-publish");

let dir: string;
let root: string;
let config: string;
let env: Record<string, string | undefined>;
const servers: Server[] = [];

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "opscrew-git-publish-"));
  root = join(dir, "Moja aplikacija š");
  await mkdir(root);
  config = join(dir, "gitconfig");
  await writeFile(config, "[user]\n\tname = Test\n\temail = test@example.com\n");
  env = {
    PATH: process.env.PATH ?? process.env.Path,
    SystemRoot: process.env.SystemRoot,
    HOME: dir,
    GIT_CONFIG_GLOBAL: config,
    GIT_CONFIG_NOSYSTEM: "1",
  };
});

afterEach(async () => {
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
  await rm(dir, { recursive: true, force: true, maxRetries: 5 });
});

/** A web server on this computer that answers every request with `answer`. */
async function serve(answer: { status: number; location?: string }) {
  const requests: IncomingMessage["headers"][] = [];
  const server = createServer((request, response) => {
    requests.push(request.headers);
    response.writeHead(answer.status, {
      ...(answer.location === undefined ? {} : { location: answer.location }),
      ...(answer.status === 401 ? { "www-authenticate": 'Basic realm="x"' } : {}),
    });
    response.end();
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { requests, address: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
}

async function git(args: string[], cwd = root): Promise<string> {
  const result = await new NodeCommandRunner().run("git", args, { cwd, env });
  if (result.exitCode !== 0) throw new Error(result.stderr);
  return result.stdout.trim();
}

/** The client a push uses, with `https://git.example.com` led to `place` on this computer. */
async function authorized(place: string, protocol: string) {
  const args: string[] = [];
  const real = new NodeCommandRunner();
  const swap = (text: string) => text.replaceAll("https://git.example.com", place);
  const runner: CommandRunner = {
    run(command, given, options) {
      args.push(...given);
      const swapped = Object.entries(options?.env ?? {}).map(([name, value]) => [
        name,
        name === "GIT_ALLOW_PROTOCOL" ? protocol : value === undefined ? value : swap(value),
      ]);
      return real.run(command, given.map(swap), { ...options, env: Object.fromEntries(swapped) });
    },
  };
  const gitDir = join(dir, "temp repo", "repo.git");
  await mkdir(join(dir, "temp repo"), { recursive: true });
  const redactor = new Redactor();
  redactor.addLiteral(TOKEN);
  redactor.addLiteral(gitBasicAuth(TOKEN));
  const isolated = isolatedGitEnv(env, {
    gitDir,
    workTree: root,
    ...(existsSync(join(root, ".git")) ? { objects: join(root, ".git", "objects") } : {}),
  });
  await new GitClient({ cwd: root, runner: real, env: isolated }).initIsolated("sha1");
  const client = new GitClient({
    cwd: root,
    runner,
    redactor,
    env: authorizedGitEnv(isolated, { url: URL_AT_HOST, token: TOKEN, gitDir }),
  });
  return { client, args };
}

describe("git with a token for one address", () => {
  it("sends the token as a header, and asks no helper when the host refuses it", async () => {
    const { requests, address } = await serve({ status: 401 });
    const elsewhere = await serve({ status: 401 });
    const marker = join(dir, "helper-ran").replaceAll("\\", "/");
    // What a user's own settings could do to the request.
    await writeFile(
      config,
      [
        "[credential]",
        `\thelper = "!f() { touch '${marker}'; }; f"`,
        `[credential "${address}"]`,
        `\thelper = "!f() { touch '${marker}'; }; f"`,
        `[http "${address}/ana"]`,
        "\textraHeader = X-Mine: 1",
        "\tfollowRedirects = true",
        `[url "${elsewhere.address}/"]`,
        `\tinsteadOf = ${address}/`,
        `\tpushInsteadOf = ${address}/`,
      ].join("\n"),
    );
    const { client, args } = await authorized(address, "http");
    const error = await client.refsAt(URL_AT_HOST).catch((e: Error) => e);
    expect(error).toBeInstanceOf(Error);
    expect(requests.length).toBeGreaterThan(0);
    for (const headers of requests) {
      expect(headers.authorization).toBe(`Basic ${gitBasicAuth(TOKEN)}`);
      expect(headers["x-mine"]).toBeUndefined();
    }
    expect(elsewhere.requests).toEqual([]);
    expect(existsSync(marker)).toBe(false);
    for (const text of [args.join(" "), String((error as Error).message)]) {
      expect(text).not.toContain(TOKEN);
      expect(text).not.toContain(gitBasicAuth(TOKEN));
    }
  });

  it("follows no redirect, so the token reaches no other host", async () => {
    const other = await serve({ status: 401 });
    const first = await serve({
      status: 302,
      location: `${other.address}/ana/shop.git/info/refs?service=git-upload-pack`,
    });
    await writeFile(config, `[http "${first.address}/ana"]\n\tfollowRedirects = true\n`);
    const { client } = await authorized(first.address, "http");
    await expect(client.refsAt(URL_AT_HOST)).rejects.toThrow(/git ls-remote failed/);
    expect(first.requests).toHaveLength(1);
    expect(other.requests).toEqual([]);
  });

  it("pushes one commit to one branch: no hook, no tag, never over other commits", async () => {
    await git(["init", "-q", "--initial-branch=main"]);
    await writeFile(join(root, "a.txt"), "a");
    await git(["add", "-A"]);
    await git(["commit", "-q", "-m", "one"]);
    const one = await git(["rev-parse", "HEAD"]);
    await git(["tag", "-a", "v1", "-m", "v1"]);
    await git(["commit", "-q", "--allow-empty", "-m", "two"]);
    const two = await git(["rev-parse", "HEAD"]);
    const marker = join(dir, "hook-ran").replaceAll("\\", "/");
    const hooks = join(dir, "hooks");
    await mkdir(hooks);
    for (const path of [join(hooks, "pre-push"), join(root, ".git", "hooks", "pre-push")]) {
      await mkdir(join(path, ".."), { recursive: true });
      await writeFile(path, `#!/bin/sh\ntouch '${marker}'\n`, { mode: 0o755 });
    }
    await writeFile(
      config,
      `[core]\n\thooksPath = ${hooks.replaceAll("\\", "/")}\n[push]\n\tfollowTags = true\n`,
    );
    const host = join(dir, "host");
    const bare = join(host, "ana", "shop.git");
    await git(["init", "-q", "--bare", bare]);

    const { client } = await authorized(host.replaceAll("\\", "/"), "file");
    expect(await client.refsAt(URL_AT_HOST)).toEqual(new Map());
    await client.pushCommit(URL_AT_HOST, two, "main");
    const refs = await client.refsAt(URL_AT_HOST);
    refs.delete("HEAD");
    expect(refs).toEqual(new Map([["refs/heads/main", two]]));
    expect(existsSync(marker)).toBe(false);
    await expect(client.pushCommit(URL_AT_HOST, one, "main")).rejects.toThrow(/git push failed/);
    expect((await client.refsAt(URL_AT_HOST)).get("refs/heads/main")).toBe(two);
    for (const file of [
      join(root, ".git", "config"),
      join(dir, "temp repo", "repo.git", "config"),
    ]) {
      expect(await readFile(file, "utf8")).not.toMatch(/Authorization|extraHeader/i);
    }
  });

  it("drops inherited settings that would lead Git elsewhere or trace the token", () => {
    const kept = plainGitEnv({
      PATH: "p",
      GIT_DIR: "x",
      GIT_TRACE_CURL: "1",
      GIT_CONFIG_PARAMETERS: "'a=b'",
      GIT_ASKPASS: "x",
      SSH_ASKPASS: "x",
      GIT_SSL_NO_VERIFY: "1",
      GIT_SSL_CAINFO: "ca.pem",
    });
    expect(kept).toEqual({ PATH: "p", GIT_SSL_CAINFO: "ca.pem" });
    expect(authorizedGitEnv(kept, { url: URL_AT_HOST, token: TOKEN, gitDir: "d" })).toMatchObject({
      GIT_ALLOW_PROTOCOL: "https",
    });
  });
});
