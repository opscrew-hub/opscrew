import { existsSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import type { CommandOptions, CommandResult, CommandRunner, FetchLike } from "@opscrew/contracts";
import { NodeCommandRunner } from "@opscrew/core";
import type { TestFolder } from "./repo";

export type FakePlatform = "github" | "gitlab" | "forgejo" | "gitea";

export const FAKE_HOSTS: Record<FakePlatform, string> = {
  github: "github.com",
  gitlab: "gitlab.com",
  forgejo: "codeberg.org",
  gitea: "gitea.com",
};

/**
 * A Git host for tests: its API behind a fake `fetch`, and each repository a real bare one on
 * disk, which the runner puts in place of the `https` address of a push or a listing.
 */
export class FakeGitHost {
  /** Every request that changes something, as `METHOD path`. */
  readonly changes: string[] = [];
  /** Every push that ran. */
  readonly pushes: string[][] = [];
  readonly commands: { args: readonly string[]; env: CommandOptions["env"] }[] = [];
  /** The visibility of each repository, by path. */
  readonly repositories = new Map<string, string>();
  /** Fails the command (`push`, `update-ref`, …) or request (`create`) after it was carried out. */
  failAfter: string | undefined;
  /** Runs once, before the next command that starts with this name. */
  before: { command: string; run: () => Promise<unknown> } | undefined;
  /** What a push answers instead of running. */
  pushRefusal: string | undefined;
  createdVisibility = "private";
  readonly #real = new NodeCommandRunner();

  constructor(
    private readonly platform: FakePlatform,
    private readonly folder: TestFolder,
    private readonly user = "ana",
  ) {}

  get host(): string {
    return FAKE_HOSTS[this.platform];
  }

  bare(path: string): string {
    return join(this.folder.outside, "host", `${path.replaceAll("/", "_")}.git`);
  }

  async add(path: string, visibility = "private"): Promise<string> {
    const bare = this.bare(path);
    await mkdir(bare, { recursive: true });
    await this.folder.git(["init", "-q", "--bare", bare]);
    this.repositories.set(path.toLowerCase(), visibility);
    return bare;
  }

  async #isEmpty(path: string): Promise<boolean> {
    return (await this.folder.git(["ls-remote", this.bare(path)])) === "";
  }

  #info(path: string, empty: boolean) {
    const visibility = this.repositories.get(path.toLowerCase());
    return {
      id: 7,
      name: path.split("/").at(-1),
      full_name: path,
      path_with_namespace: path,
      private: visibility === "private",
      visibility,
      default_branch: "main",
      html_url: `https://${this.host}/${path}`,
      web_url: `https://${this.host}/${path}`,
      empty,
      empty_repo: empty,
    };
  }

  readonly fetch: FetchLike = async (input, init) => {
    const method = init?.method ?? "GET";
    const path = new URL(String(input)).pathname.replace(/^\/api\/v[14]/, "");
    const answer = (body: unknown, status = 200) =>
      new Response(JSON.stringify(body), {
        status,
        headers: { "content-type": "application/json" },
      });
    if (method === "GET" && path === "/user") {
      return answer({ login: this.user, username: this.user, id: 1 });
    }
    if (method === "GET" && path.startsWith("/namespaces/")) return answer({ id: 42 });
    const repo = /^\/(?:repos\/([^/]+\/[^/]+)|projects\/([^/]+))(\/commits)?$/.exec(path);
    if (method === "GET" && repo) {
      const name = decodeURIComponent(repo[1] ?? repo[2] ?? "");
      if (!this.repositories.has(name.toLowerCase())) return answer({ message: "Not Found" }, 404);
      const empty = await this.#isEmpty(name);
      if (repo[3] !== undefined) return empty ? answer({}, 409) : answer([{}]);
      return answer(this.#info(name, empty));
    }
    if (method === "POST") {
      this.changes.push(`${method} ${path}`);
      const owner = /^\/orgs\/([^/]+)\/repos$/.exec(path)?.[1];
      const { name, namespace_id } = JSON.parse(String(init?.body)) as {
        name: string;
        namespace_id?: number;
      };
      const full = `${owner ?? (namespace_id === undefined ? this.user : "acme")}/${name}`;
      await this.add(full, this.createdVisibility);
      if (this.failAfter === "create") throw new TypeError("fetch failed");
      return answer(this.#info(full, true), 201);
    }
    throw new Error(`unexpected request: ${method} ${path}`);
  };

  readonly runner: CommandRunner = {
    run: async (command, args, options): Promise<CommandResult> => {
      const git = args.slice(2);
      const name = git.find((arg) => !arg.startsWith("-")) ?? "";
      this.commands.push({ args, env: options?.env });
      const { before } = this;
      if (before?.command === name) {
        this.before = undefined;
        await before.run();
      }
      const network = name === "push" || name === "ls-remote";
      if (name === "push") {
        this.pushes.push(git);
        if (this.pushRefusal !== undefined) {
          return { exitCode: 1, stdout: "", stderr: this.pushRefusal };
        }
      }
      const result = await this.#real.run(
        command,
        network ? args.map((arg) => this.#local(arg)) : args,
        network
          ? { ...options, env: { ...options?.env, GIT_ALLOW_PROTOCOL: "file" } }
          : (options ?? {}),
      );
      return this.failAfter === name
        ? { exitCode: 1, stdout: "", stderr: "the connection was lost" }
        : result;
    },
  };

  #local(arg: string): string {
    const path = new RegExp(`^https://${this.host.replaceAll(".", "\\.")}/(.+)\\.git$`).exec(arg);
    if (path?.[1] === undefined) return arg;
    const bare = this.bare(path[1]);
    if (!existsSync(bare)) throw new Error(`no repository at ${arg}`);
    return bare;
  }
}
