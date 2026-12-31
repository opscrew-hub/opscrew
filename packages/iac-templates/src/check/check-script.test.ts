import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  crashLoopRecipeText,
  crashLoopStepScripts,
  planCrashLoopRearm,
  renderCrashLoopScript,
} from "@opscrew/connector-ssh-host";
import { sha256Hex } from "@opscrew/core";
import { fakeSecret } from "@opscrew/core/testing";
import { type CredentialsRecord, serializeArtifact } from "@opscrew/plan-schema";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  CHECK_COMMAND,
  type CheckConfig,
  type CheckEnvironment,
  type CheckIo,
  parseCryptState,
  run,
  type ServerEntry,
  type ServerReach,
  STANDBY_ALERTS,
  STANDBY_CHECK_COMMAND,
  scheduledFailed,
  scheduledLog,
  sshRead,
} from "../../check/check.mjs";
import { readCheckScript } from "../../scripts/gen-modules";

const REPOSITORY = "example-org/example-app";
const API = `https://api.github.com/repos/${REPOSITORY}`;
const SERVER_HOST = "203.0.113.10";
const START = new Date("2026-10-28T12:00:00.000Z");

/** The test's secrets, made at run time so no secret-shaped literal is committed. */
const SECRETS = {
  token: fakeSecret("github-token", "check"),
  sshKey: fakeSecret("private-key-pem", "check"),
  webhook: `https://hooks.example.com/opscrew/${fakeSecret("generic-password", "webhook")}`,
  ntfyToken: fakeSecret("generic-password", "ntfy"),
  inBody: fakeSecret("stripe-live-key", "body"),
};

const REACH: ServerReach = {
  host: SERVER_HOST,
  port: 2222,
  user: "deploy",
  knownHosts: `[${SERVER_HOST}]:2222 ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIFAKEFAKEFAKEFAKEFAKEFAKEFAKEFAKEFAKEFAKEFAKE`,
};

/** The app server's entry in the server secret's list. */
const APP_ENTRY: ServerEntry = { id: "app", ...REACH };

/** An extra server's entry, at its private address. */
const DATA_ENTRY: ServerEntry = {
  id: "data",
  host: "10.200.4.2",
  port: 22,
  user: "deploy",
  knownHosts:
    "10.200.4.2 ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIDATADATADATADATADATADATADATADATADATADATADATA",
};

const PROD: CheckEnvironment = {
  key: "example-app/prod",
  hosts: [{ hostname: "example.com", healthPath: "/health" }],
  server: { id: "hetzner-example-app", secret: "OPSCREW_CHECK_SERVER", via: "github" },
};

function config(o: Partial<CheckConfig> = {}): CheckConfig {
  return {
    version: 1,
    intervalMinutes: 15,
    thresholds: {
      diskWarn: 85,
      diskHigh: 95,
      certDays: 14,
      tries: 3,
      retrySeconds: 30,
      timeoutSeconds: 10,
    },
    public: true,
    environments: [PROD],
    ...o,
  };
}

interface FakeIssue {
  number: number;
  title: string;
  body: string;
  state: "open" | "closed";
  state_reason?: string;
  created_at: string;
  labels: string[];
  comments: string[];
  /** The ids of the bot's own `eyes` reactions. */
  eyes?: number[];
  /** A pull request, which GitHub lists with the issues. */
  pullRequest?: boolean;
}

/** What a checked host answers: a status, a status with a body, no answer in time, or an error. */
type HostReply =
  | number
  | { status: number; body: string; headers?: Record<string, string> }
  | "timeout"
  | { code: string };

/** A repository on a fake GitHub, the checked hosts, the servers' disks and the webhook. */
class World {
  issues: FakeIssue[] = [];
  labels = new Set<string>();
  hasIssues = true;
  issuesGone = false;
  private = false;
  lastCommit = "2026-10-20T12:00:00.000Z";
  failCreate = false;
  hosts = new Map<string, HostReply[]>();
  certDays = new Map<string, number | Error>();
  disks = new Map<string, string | Error>();
  localDisk = "";
  /** What the pods job's step before wrote. */
  pods: string | undefined;
  /** For each read on the server's own runner, whether it asked for the standby too. */
  localStandby: boolean[] = [];
  posts: { headers: Record<string, string>; body: string }[] = [];
  logs: string[] = [];
  summaries: string[] = [];
  outputs: string[] = [];
  sleeps: number[] = [];
  /** How often an issue's title, text or state was changed. */
  edits = 0;
  reactions = 0;
  /** The method of the calls about reactions that GitHub refuses. */
  failReaction: "GET" | "POST" | "DELETE" | undefined;
  sshCalls: { server: ServerReach; key: string }[] = [];
  hostRequests: string[] = [];
  pagesRead: number[] = [];
  clock = START;
  config = config();
  /** The checkout's committed files, by their path from the repository's root. */
  files = new Map<string, string>();

  constructor() {
    // A pull request with the label and a marker is never taken for an issue.
    this.issues.push({
      number: 1,
      title: "A pull request",
      body: "<!-- opscrew-check:example-app/prod/https/example.com -->",
      state: "open",
      created_at: START.toISOString(),
      labels: ["opscrew-check"],
      comments: [],
      pullRequest: true,
    });
  }

  /** Each host, or one path of it (`example.com/`), answers `replies` in turn, the last again and again. */
  answer(hostname: string, ...replies: HostReply[]): void {
    this.hosts.set(hostname, replies);
  }

  open(): FakeIssue[] {
    return this.issues.filter((issue) => issue.state === "open" && !issue.pullRequest);
  }

  later(minutes: number): void {
    this.clock = new Date(this.clock.getTime() + minutes * 60_000);
  }

  io(argv: string[] = []): CheckIo {
    return {
      config: this.config,
      argv,
      fetch: (async (input: string | URL, init?: RequestInit) =>
        this.fetch(String(input), init ?? {})) as typeof fetch,
      tlsDaysLeft: async (hostname) => {
        const days = this.certDays.get(hostname) ?? 60;
        if (days instanceof Error) throw days;
        return days;
      },
      ssh: async (server, key) => {
        this.sshCalls.push({ server, key });
        const disk = this.disks.get(server.host) ?? df(40);
        if (disk instanceof Error) throw disk;
        return disk;
      },
      local: async (standby) => {
        this.localStandby.push(standby === true);
        return this.localDisk;
      },
      repoFile: async (path) => this.files.get(path),
      pods: async () => this.pods,
      sleep: async (ms) => {
        this.sleeps.push(ms);
        this.clock = new Date(this.clock.getTime() + ms);
      },
      now: () => this.clock,
      log: (line) => this.logs.push(line),
      summary: async (text) => {
        this.summaries.push(text);
      },
      output: async (text) => {
        this.outputs.push(text);
      },
    };
  }

  private async fetch(url: string, init: RequestInit): Promise<Response> {
    const headers = { ...(init.headers as Record<string, string> | undefined) };
    if (url === SECRETS.webhook) {
      this.posts.push({ headers, body: String(init.body) });
      return new Response(null, { status: 200 });
    }
    if (url.startsWith(API)) {
      expect(headers.authorization).toBe(`Bearer ${SECRETS.token}`);
      const body = typeof init.body === "string" ? JSON.parse(init.body) : undefined;
      return this.github(init.method ?? "GET", url.slice(API.length), body);
    }
    const { hostname, pathname } = new URL(url);
    this.hostRequests.push(url);
    const queue = this.hosts.get(`${hostname}${pathname}`) ?? this.hosts.get(hostname) ?? [200];
    const reply = (queue.length > 1 ? queue.shift() : queue[0]) as HostReply;
    if (reply === "timeout") throw new DOMException("The operation timed out.", "TimeoutError");
    if (typeof reply === "object" && "code" in reply) {
      // Node's own message names the address; only the code may reach any text.
      const cause = Object.assign(new Error(`connect ${reply.code} ${SERVER_HOST}:443`), {
        code: reply.code,
      });
      throw new TypeError("fetch failed", { cause });
    }
    if (typeof reply === "number") return new Response("ok", { status: reply });
    return new Response(reply.body, { status: reply.status, headers: reply.headers });
  }

  private github(method: string, path: string, body: Record<string, unknown>): Response {
    const json = (value: unknown, status = 200) => Response.json(value, { status });
    const issue = /^\/issues\/(\d+)(\/comments)?$/.exec(path);
    if (method === "GET" && path === "") {
      return json({ has_issues: this.hasIssues, private: this.private, default_branch: "main" });
    }
    if (method === "GET" && path === "/commits/main") {
      return json({ commit: { committer: { date: this.lastCommit } } });
    }
    if (method === "POST" && path === "/labels") {
      if (this.labels.has(String(body.name))) return json({ message: "exists" }, 422);
      this.labels.add(String(body.name));
      return json({}, 201);
    }
    const list = /^\/issues\?labels=opscrew-check&state=open&per_page=100&page=(\d+)$/.exec(path);
    if (method === "GET" && list !== null) {
      if (this.issuesGone) return json({ message: "Issues are disabled" }, 410);
      const page = Number(list[1]);
      this.pagesRead.push(page);
      return json(
        this.issues
          .filter((i) => i.state === "open")
          .slice((page - 1) * 100, page * 100)
          .map(({ pullRequest, ...i }) => ({ ...i, ...(pullRequest ? { pull_request: {} } : {}) })),
      );
    }
    if (method === "POST" && path === "/issues") {
      if (this.failCreate) return json({ message: "boom" }, 500);
      const created: FakeIssue = {
        number: this.issues.length + 1,
        title: String(body.title),
        body: String(body.body),
        state: "open",
        created_at: this.clock.toISOString(),
        labels: body.labels as string[],
        comments: [],
      };
      this.issues.push(created);
      return json({ number: created.number }, 201);
    }
    const reaction = /^\/issues\/(\d+)\/reactions(?:\/(\d+)|\?content=eyes&per_page=100)?$/.exec(
      path,
    );
    const reacted = this.issues.find((i) => i.number === Number(reaction?.[1]));
    if (reacted !== undefined) {
      const eyes = reacted.eyes ?? [];
      if (method === this.failReaction) return json({ message: "Forbidden" }, 403);
      if (method === "GET") {
        // A person's own reaction is never the check's.
        return json([
          { id: 7, user: { login: "someone" } },
          ...eyes.map((id) => ({ id, user: { login: "github-actions[bot]" } })),
        ]);
      }
      if (method === "POST") {
        expect(body).toEqual({ content: "eyes" });
        this.reactions += 1;
        reacted.eyes = [...eyes, 100 + this.reactions];
        return json({ id: 100 + this.reactions }, 201);
      }
      expect([method, eyes]).toEqual(["DELETE", [Number(reaction?.[2])]]);
      reacted.eyes = [];
      return new Response(null, { status: 204 });
    }
    const found = this.issues.find((i) => i.number === Number(issue?.[1]));
    if (found !== undefined && method === "POST" && issue?.[2] !== undefined) {
      found.comments.push(String(body.body));
      return json({}, 201);
    }
    if (found !== undefined && method === "PATCH") {
      Object.assign(found, body);
      this.edits += 1;
      return json({});
    }
    throw new Error(`The fake GitHub has no ${method} ${path}.`);
  }

  /** Every text a person can read: issues, comments, webhook posts, the summary and the log. */
  texts(): string[] {
    return [
      ...this.issues.flatMap((issue) => [issue.title, issue.body, ...issue.comments]),
      ...this.posts.map((post) => `${JSON.stringify(post.headers)} ${post.body}`),
      ...this.summaries,
      ...this.logs.filter((line) => !line.startsWith("::add-mask::")),
    ];
  }
}

function env(o: Record<string, string | undefined> = {}): Record<string, string | undefined> {
  return {
    GITHUB_TOKEN: SECRETS.token,
    GITHUB_REPOSITORY: REPOSITORY,
    OPSCREW_CHECK_PAUSED: "",
    OPSCREW_CHECK_SSH_KEY: SECRETS.sshKey,
    OPSCREW_CHECK_SERVER: JSON.stringify([APP_ENTRY]),
    OPSCREW_CHECK_WEBHOOK: SECRETS.webhook,
    ...o,
  };
}

/** `df -P -B1 /` output for a 40 GB disk `percent` full. */
function df(percent: number): string {
  const total = 40_000_000_000;
  const used = (total * percent) / 100;
  return [
    "Filesystem     1-blocks        Used   Available Capacity Mounted on",
    `/dev/sda1   ${total} ${used} ${total - used}      ${percent}% /`,
    // CHECK_COMMAND's line after df's, which an older OpsCrew's key (only df) never prints.
    "scheduled",
    "",
  ].join("\n");
}

function webhookConfig(webhook: CheckConfig["webhook"]): CheckConfig {
  return config({ webhook });
}

describe("check.mjs", () => {
  it("opens one issue when the app goes down, comments only on a change, and closes it with how long it lasted", async () => {
    const world = new World();
    expect(await run(env(), world.io())).toBe(0);
    expect(world.open()).toEqual([]);
    expect(world.labels.has("opscrew-check")).toBe(true);

    world.answer("example.com", 503);
    world.later(15);
    expect(await run(env(), world.io())).toBe(0);
    expect(world.sleeps).toEqual([30_000, 30_000]);
    expect(world.open()).toHaveLength(1);
    const [down] = world.open();
    expect(down?.title).toBe("OpsCrew check: example-app (prod) answers HTTP 503 on example.com");
    expect(down?.labels).toEqual(["opscrew-check"]);
    expect(down?.body).toContain("<!-- opscrew-check:example-app/prod/https/example.com -->");
    expect(down?.body).toContain(
      "https://example.com/health failed 3 tries, 30 seconds apart. The last try got HTTP 503.",
    );
    expect(down?.body).toContain("Since 2026-10-28 12:16 UTC.");

    // Still down the same way: nothing new.
    world.later(15);
    expect(await run(env(), world.io())).toBe(0);
    expect(world.open()).toHaveLength(1);
    expect(down?.comments).toEqual([]);

    // What fails changes (the connection is refused now): one comment and the new title. The
    // certificate failing too opens an issue of its own.
    world.answer("example.com", { code: "ECONNREFUSED" });
    world.certDays.set("example.com", 10);
    world.later(15);
    expect(await run(env(), world.io())).toBe(0);
    expect(down?.comments).toHaveLength(1);
    expect(down?.comments[0]).toContain("What fails changed.");
    expect(down?.comments[0]).toContain("The last try got the error ECONNREFUSED.");
    expect(down?.title).toBe("OpsCrew check: example-app (prod) does not answer on example.com");
    expect(world.open().map((issue) => issue.title)).toEqual([
      "OpsCrew check: example-app (prod) does not answer on example.com",
      "OpsCrew check: example-app (prod) certificate expires within 14 days on example.com",
    ]);

    world.answer("example.com", 200);
    world.certDays.set("example.com", 89);
    world.later(15);
    expect(await run(env(), world.io())).toBe(0);
    expect(world.open()).toEqual([]);
    expect(down?.state_reason).toBe("completed");
    // Opened at 12:16 and closed at 13:03: each failing run waits a minute between its tries.
    expect(down?.comments.at(-1)).toBe("Resolved after 47 minutes.");
  });

  it("opens nothing for one slow answer", async () => {
    const world = new World();
    world.answer("example.com", "timeout", 200);
    expect(await run(env(), world.io())).toBe(0);
    expect(world.sleeps).toEqual([30_000]);
    expect(world.open()).toEqual([]);
    expect(world.logs).toContain(
      "https://example.com/health: no answer within 10 seconds (try 1 of 3)",
    );
  });

  it("opens nothing for an app closed for maintenance, and says that it is closed", async () => {
    const world = new World();
    const headers = { "x-opscrew-maintenance": "on", "retry-after": "300" };
    world.answer("example.com", { status: 503, body: "<h1>Closed</h1>", headers });
    expect(await run(env(), world.io())).toBe(0);
    expect(world.sleeps).toEqual([]);
    expect(world.open()).toEqual([]);
    expect(world.logs).toContain(
      "example.com: example-app (prod) is closed for maintenance and shows its page; skipping site-down alert.",
    );

    // Behind a load balancer the health check is answered with 200 while the app is closed.
    world.answer("example.com", { status: 200, body: "", headers });
    expect(await run(env(), world.io())).toBe(0);
    expect(world.open()).toEqual([]);
    expect(world.logs.filter((line) => line.includes("is closed for maintenance"))).toHaveLength(2);
  });

  /** A redirect to the login page of Cloudflare Access. */
  const accessLogin = {
    status: 302,
    body: "",
    headers: {
      location:
        "https://acme.cloudflareaccess.com/cdn-cgi/access/login/example.com?redirect_url=%2F",
    },
  };
  /** The app belongs behind Cloudflare Access. */
  const behindAccess = (world: World, healthPath = "/") => {
    world.config = config({
      environments: [{ ...PROD, hosts: [{ hostname: "example.com", healthPath, access: true }] }],
    });
  };
  const NOT_BEHIND =
    "OpsCrew check: example-app (prod) is not behind Cloudflare Access on example.com";

  it("behind Cloudflare Access, its login page passes and says nothing of the app", async () => {
    const world = new World();
    behindAccess(world);
    world.answer("example.com", accessLogin);
    expect(await run(env(), world.io())).toBe(0);
    expect(world.open()).toEqual([]);
    expect(world.sleeps).toEqual([]);
    expect(world.logs).toContain(
      "example.com: a visitor without a login is sent to Cloudflare Access, so the app itself can't be asked from outside.",
    );
  });

  it("reports an app that belongs behind Cloudflare Access and answers by itself", async () => {
    for (const answer of [200, 401, 404, { status: 302, body: "", headers: { location: "/en" } }]) {
      const world = new World();
      behindAccess(world);
      world.answer("example.com", answer);
      await run(env(), world.io());
      const [issue] = world.open();
      expect(issue?.title).toBe(NOT_BEHIND);
      expect(issue?.body).toContain(
        `https://example.com/ belongs behind Cloudflare Access, but it answered HTTP ${typeof answer === "number" ? answer : answer.status} and did not send a visitor to Cloudflare Access, so whoever knows the address reaches the app.`,
      );
      expect(issue?.body).toContain("Run `npx opscrew provision`");

      world.answer("example.com", accessLogin);
      await run(env(), world.io());
      expect(world.open()).toEqual([]);
    }
  });

  it("doesn't call an app behind Access open for Cloudflare's own refusal, an error or silence", async () => {
    for (const [answer, title] of [
      [403, "answers HTTP 403"],
      [521, "answers HTTP 521"],
      ["timeout", "does not answer"],
    ] as const) {
      const world = new World();
      behindAccess(world);
      world.answer("example.com", answer);
      await run(env(), world.io());
      expect(world.open().map((issue) => issue.title)).toEqual([
        `OpsCrew check: example-app (prod) ${title} on example.com`,
      ]);
    }
  });

  it("asks an app behind Access for its front page beside a health path of its own", async () => {
    const world = new World();
    behindAccess(world, "/up");
    world.answer("example.com/", accessLogin);
    world.answer("example.com/up", 200);
    expect(await run(env(), world.io())).toBe(0);
    expect(world.open()).toEqual([]);
    expect(world.hostRequests.toSorted()).toEqual([
      "https://example.com/",
      "https://example.com/up",
    ]);

    // The health path answers either way: only the front page shows that Access is gone.
    world.answer("example.com/", 200);
    await run(env(), world.io());
    expect(world.open().map((issue) => issue.title)).toEqual([NOT_BEHIND]);
    expect(world.open()[0]?.body).toContain("https://example.com/ belongs behind");

    // An outage meanwhile has an issue of its own, from the same requests; each closes on its own.
    const DOWN = "OpsCrew check: example-app (prod) answers HTTP 502 on example.com";
    world.answer("example.com/up", 502);
    world.hostRequests.length = 0;
    await run(env(), world.io());
    expect(world.open().map((issue) => issue.title)).toEqual([NOT_BEHIND, DOWN]);
    expect(world.hostRequests).toHaveLength(6);
    world.answer("example.com/", accessLogin);
    await run(env(), world.io());
    expect(world.open().map((issue) => issue.title)).toEqual([DOWN]);
    world.answer("example.com/up", 200);
    await run(env(), world.io());
    expect(world.open()).toEqual([]);
  });

  it("says that an app isn't behind Access although a later try got no answer", async () => {
    const world = new World();
    behindAccess(world);
    world.answer("example.com", 200, 200, "timeout");
    await run(env(), world.io());
    expect(world.open().map((issue) => issue.title)).toEqual([NOT_BEHIND]);
  });

  it("changes nothing where the front page doesn't show whether Access is there", async () => {
    const world = new World();
    behindAccess(world, "/up");
    world.answer("example.com/", "timeout");
    world.answer("example.com/up", 200);
    expect(await run(env(), world.io())).toBe(0);
    expect(world.open()).toEqual([]);
    expect(world.logs).toContain(
      "::warning::https://example.com/ got no answer within 10 seconds, so this run can't tell whether example-app (prod) is behind Cloudflare Access.",
    );
  });

  it("closes the issue of an outage once the app answers, although its front page is unclear", async () => {
    const world = new World();
    behindAccess(world, "/up");
    world.answer("example.com/", 200);
    world.answer("example.com/up", 502);
    await run(env(), world.io());
    expect(world.open()).toHaveLength(2);
    world.answer("example.com/", 403);
    world.answer("example.com/up", 200);
    await run(env(), world.io());
    // What isn't known stays: nobody saw Access come back.
    expect(world.open().map((issue) => issue.title)).toEqual([NOT_BEHIND]);
  });

  it("passes www on Cloudflare's hosting, which redirects to the domain before Access is asked", async () => {
    const world = new World();
    world.config = config({
      environments: [
        {
          ...PROD,
          hosts: [
            { hostname: "example.com", healthPath: "/", access: true },
            { hostname: "www.example.com", healthPath: "/" },
          ],
        },
      ],
    });
    world.answer("example.com", accessLogin);
    const headers = { location: "https://example.com/" };
    world.answer("www.example.com", { status: 301, body: "", headers });
    expect(await run(env(), world.io())).toBe(0);
    expect(world.open()).toEqual([]);
  });

  it("takes a login page nobody planned for no answer of the app, neither good nor bad", async () => {
    const world = new World();
    world.answer("example.com", 502);
    await run(env(), world.io());
    const open = world.open();
    expect(open).toHaveLength(1);

    world.answer("example.com", accessLogin);
    expect(await run(env(), world.io())).toBe(0);
    expect(world.open()).toEqual(open);
    expect(world.logs).toContain(
      "::warning::https://example.com/health was not checked: Cloudflare Access's login page answers there instead of example-app (prod).",
    );
  });

  it("reports a certificate with 10 days left, and leaves it alone while the host can't be reached", async () => {
    const world = new World();
    world.certDays.set("example.com", 10);
    await run(env(), world.io());
    const [issue] = world.open();
    expect(issue?.title).toBe(
      "OpsCrew check: example-app (prod) certificate expires within 14 days on example.com",
    );
    expect(issue?.body).toContain("The certificate of example.com expires in 10 days.");
    expect(issue?.body).toContain("renewal is failing");

    world.certDays.set(
      "example.com",
      Object.assign(new Error("refused"), { code: "ECONNREFUSED" }),
    );
    await run(env(), world.io());
    expect(world.open()).toEqual([issue]);
    expect(issue?.comments).toEqual([]);
  });

  it("reports a disk at 86% as a warning, then at 96% as high, over SSH with the check key", async () => {
    const world = new World();
    world.disks.set(SERVER_HOST, df(86));
    await run(env(), world.io());
    expect(world.sshCalls).toEqual([{ server: APP_ENTRY, key: SECRETS.sshKey }]);
    const [issue] = world.open();
    expect(issue?.title).toBe(
      "OpsCrew check: example-app (prod) disk over 85% full on hetzner-example-app",
    );
    expect(issue?.body).toContain(
      "The disk of the server hetzner-example-app is 86% full: 5.6 GB free of 40.0 GB.",
    );
    expect(issue?.body).toContain("Old container images and logs usually fill it.");

    world.disks.set(SERVER_HOST, df(96));
    await run(env(), world.io());
    expect(issue?.title).toBe(
      "OpsCrew check: example-app (prod) disk over 95% full on hetzner-example-app",
    );
    expect(issue?.comments).toEqual([
      expect.stringContaining("is 96% full: 1.6 GB free of 40.0 GB."),
    ]);
  });

  it("skips paused and destroyed environments and closes their issues with the reason", async () => {
    const world = new World();
    world.config = config({
      environments: [
        PROD,
        {
          key: "example-app/staging",
          hosts: [{ hostname: "staging.example.com", healthPath: "/health" }],
        },
      ],
    });
    world.answer("example.com", 503);
    world.answer("staging.example.com", 503);
    await run(env(), world.io());
    expect(world.open()).toHaveLength(2);
    world.hostRequests = [];
    world.sshCalls = [];

    const paused = JSON.stringify({
      "example-app/prod": { reason: "retarget", since: START.toISOString() },
      "example-app/staging": { reason: "destroyed", since: START.toISOString() },
    });
    expect(await run(env({ OPSCREW_CHECK_PAUSED: paused }), world.io())).toBe(0);
    expect(world.hostRequests).toEqual([]);
    expect(world.sshCalls).toEqual([]);
    expect(world.open()).toEqual([]);
    const [prod, staging] = world.issues.slice(1);
    expect(prod?.state_reason).toBe("not_planned");
    expect(prod?.comments).toEqual([
      expect.stringContaining("OpsCrew is moving this app to another server"),
    ]);
    expect(staging?.comments).toEqual([
      expect.stringContaining("This environment was destroyed (`opscrew destroy`)"),
    ]);
  });

  it("closes an open issue whose key check.json no longer lists", async () => {
    const world = new World();
    world.config = config({
      environments: [
        PROD,
        { key: "docs/prod", hosts: [{ hostname: "docs.example.com", healthPath: "/" }] },
      ],
    });
    world.answer("docs.example.com", 500);
    await run(env(), world.io());
    expect(world.open()).toHaveLength(1);

    world.config = config();
    await run(env(), world.io());
    expect(world.open()).toEqual([]);
    expect(world.issues[1]?.comments).toEqual([
      "Closed: the check no longer checks this, as opscrew/check/check.json does not list it any more.",
    ]);
  });

  it("warns about GitHub's 60-day rule from day 50 in a public repository, and closes the warning after a newer commit", async () => {
    const world = new World();
    world.lastCommit = new Date(START.getTime() - 49 * 86_400_000).toISOString();
    await run(env(), world.io());
    expect(world.open()).toEqual([]);

    world.lastCommit = new Date(START.getTime() - 50 * 86_400_000).toISOString();
    await run(env(), world.io());
    const [issue] = world.open();
    expect(issue?.title).toBe(
      "OpsCrew check: GitHub turns this check off after 60 days without activity",
    );
    expect(issue?.body).toContain("<!-- opscrew-check:inactivity -->");
    expect(issue?.body).toContain("the last commit on main is 50 days old");
    expect(issue?.body).toContain("push any commit to main");
    expect(issue?.body).toContain('select "Enable workflow"');

    world.lastCommit = START.toISOString();
    await run(env(), world.io());
    expect(world.open()).toEqual([]);
    expect(issue?.state_reason).toBe("completed");
  });

  it("never warns about inactivity in a private repository", async () => {
    const world = new World();
    world.private = true;
    world.lastCommit = new Date(START.getTime() - 80 * 86_400_000).toISOString();
    await run(env(), world.io());
    expect(world.open()).toEqual([]);
  });

  it.each([
    [
      "has_issues false",
      (world: World) => {
        world.hasIssues = false;
      },
    ],
    [
      "410 Gone",
      (world: World) => {
        world.issuesGone = true;
      },
    ],
  ])(
    "posts the webhook, writes the job summary and exits 1 when issues are off (%s)",
    async (_, off) => {
      const world = new World();
      world.config = webhookConfig("slack");
      off(world);
      world.answer("example.com", 502);
      expect(await run(env(), world.io())).toBe(1);
      expect(world.issues).toHaveLength(1);
      expect(world.posts).toHaveLength(1);
      expect(JSON.parse(world.posts[0]?.body ?? "").text).toContain(
        "OpsCrew check: example-app (prod) answers HTTP 502 on example.com",
      );
      expect(world.summaries.join("")).toContain("Issues are turned off in this repository");
      expect(world.summaries.join("")).toContain(
        "- example-app/prod/https/example.com: failed: https://example.com/health failed 3 tries",
      );
    },
  );

  describe("webhooks", () => {
    /** A health path long enough to pass every webhook's limit. */
    const LONG = `/${"a".repeat(5000)}`;

    function longWorld(webhook: CheckConfig["webhook"]): World {
      const world = new World();
      world.config = config({
        webhook,
        environments: [
          { key: "example-app/prod", hosts: [{ hostname: "example.com", healthPath: LONG }] },
        ],
      });
      world.answer("example.com", 500);
      return world;
    }

    it("posts Slack's text, cut at 4,000 characters, when an issue opens and closes", async () => {
      const world = longWorld("slack");
      await run(env(), world.io());
      world.answer("example.com", 200);
      world.later(5);
      await run(env(), world.io());
      const [opened, closed] = world.posts.map((post) => JSON.parse(post.body));
      expect(Object.keys(opened)).toEqual(["text"]);
      expect(opened.text).toHaveLength(4000);
      expect(opened.text.startsWith("OpsCrew check: example-app (prod) answers HTTP 500")).toBe(
        true,
      );
      expect(world.posts[0]?.headers["content-type"]).toBe("application/json");
      expect(closed.text).toBe(
        `OpsCrew check: resolved, example-app (prod), HTTPS on example.com\nResolved after 5 minutes.\nIssue #2 in ${REPOSITORY}.`,
      );
    });

    it("posts Discord's content, cut at 2,000 characters, with no mentions", async () => {
      const world = longWorld("discord");
      await run(env(), world.io());
      const body = JSON.parse(world.posts[0]?.body ?? "");
      expect(body.allowed_mentions).toEqual({ parse: [] });
      expect(body.content).toHaveLength(2000);
    });

    it("posts ntfy's body, cut at 4,096 bytes, with its title, priority and token", async () => {
      const world = longWorld("ntfy");
      await run(env({ OPSCREW_CHECK_NTFY_TOKEN: SECRETS.ntfyToken }), world.io());
      world.answer("example.com", 200);
      await run(env(), world.io());
      const [opened, closed] = world.posts;
      expect(Buffer.byteLength(opened?.body ?? "")).toBeLessThanOrEqual(4096);
      expect(Buffer.byteLength(opened?.body ?? "")).toBeGreaterThan(4090);
      expect(opened?.headers).toEqual({
        title: "OpsCrew check: example-app (prod) answers HTTP 500 on example.com",
        priority: "4",
        authorization: `Bearer ${SECRETS.ntfyToken}`,
      });
      expect(closed?.headers).toEqual({
        title: "OpsCrew check: resolved, example-app (prod), HTTPS on example.com",
        priority: "3",
      });
    });

    it("says when a webhook fails, without its address", async () => {
      const world = new World();
      world.config = webhookConfig("slack");
      world.answer("example.com", 500);
      const io = world.io();
      const fetch = io.fetch;
      io.fetch = (async (input: string | URL, init?: RequestInit) =>
        String(input) === SECRETS.webhook
          ? new Response(null, { status: 404 })
          : fetch(input, init)) as typeof fetch;
      expect(await run(env(), io)).toBe(1);
      expect(world.logs).toContain("::error::The slack webhook failed (HTTP 404).");
      expect(world.texts().join("\n")).not.toContain(SECRETS.webhook);
    });
  });

  it("never lets a response's body or headers, an address or a secret reach any text, and masks the secrets", async () => {
    const world = new World();
    world.config = webhookConfig("ntfy");
    world.answer("example.com", {
      status: 500,
      body: `{"error":"db down","dsn":"${SECRETS.inBody}"}`,
      headers: { "x-debug": SECRETS.inBody },
    });
    world.disks.set(SERVER_HOST, df(97));
    await run(env({ OPSCREW_CHECK_NTFY_TOKEN: SECRETS.ntfyToken }), world.io());
    world.answer("example.com", { code: "ECONNREFUSED" });
    world.disks.set(SERVER_HOST, new Error(`ssh: connect to host ${SERVER_HOST} port 2222`));
    await run(env({ OPSCREW_CHECK_NTFY_TOKEN: SECRETS.ntfyToken }), world.io());
    expect(world.open()).toHaveLength(2);

    const texts = world.texts().join("\n");
    for (const value of [
      SECRETS.inBody,
      SECRETS.sshKey,
      SECRETS.webhook,
      SECRETS.token,
      SERVER_HOST,
      "db down",
    ]) {
      expect(texts).not.toContain(value);
    }
    // Only ntfy's own header carries its token.
    expect(texts.replaceAll(`"authorization":"Bearer ${SECRETS.ntfyToken}"`, "")).not.toContain(
      SECRETS.ntfyToken,
    );
    const masks = world.logs.filter((line) => line.startsWith("::add-mask::"));
    expect(masks).toContain(`::add-mask::${SECRETS.webhook}`);
    expect(masks).toContain(`::add-mask::${SECRETS.ntfyToken}`);
    expect(masks).toContain(`::add-mask::${SERVER_HOST}`);
    expect(masks).toContain(`::add-mask::${REACH.knownHosts}`);
    expect(masks).toContain(`::add-mask::${JSON.stringify([APP_ENTRY])}`);
    for (const line of SECRETS.sshKey.split("\n").filter((l) => l.trim() !== "")) {
      expect(masks).toContain(`::add-mask::${line.trim()}`);
    }
  });

  describe("--only pods:<app>/<env>", () => {
    const JOBS: CheckEnvironment = { key: "jobs/prod", app: "jobs", hosts: [], pods: true };
    const only = ["--only", "pods:jobs/prod"];

    it("leaves the pods to their own job", async () => {
      const world = new World();
      world.config = config({ environments: [PROD, JOBS] });
      expect(await run(env(), world.io())).toBe(0);
      expect(world.open()).toEqual([]);
    });

    it("opens an issue with what is wrong, and closes it once the pods are ready", async () => {
      const world = new World();
      world.config = config({ environments: [PROD, JOBS] });
      const problem = "jobs-web: 0 of 1 pod ready (CrashLoopBackOff).";
      world.pods = JSON.stringify({ version: 1, problems: [problem, "@someone `x` <b>"] });
      await run(env(), world.io(only));
      expect(world.hostRequests).toEqual([]);
      expect(world.sshCalls).toEqual([]);
      const [issue] = world.open();
      expect(issue?.title).toBe("OpsCrew check: jobs (prod) isn't healthy in the cluster");
      expect(issue?.body).toContain(problem);
      expect(issue?.body).not.toContain("@someone");
      expect(issue?.body).toContain("npx opscrew status");

      // The main job never closes it.
      await run(env(), world.io());
      expect(world.open()).toHaveLength(1);
      world.pods = JSON.stringify({ version: 1, problems: [] });
      await run(env(), world.io(only));
      expect(world.open()).toEqual([]);
    });

    it.each([undefined, "", "not json", "{}"])("says the pods can't be read: %j", async (pods) => {
      const world = new World();
      world.config = config({ environments: [JOBS] });
      world.pods = pods;
      await run(env(), world.io(only));
      expect(world.open().map((issue) => issue.title)).toEqual([
        "OpsCrew check: the pods of jobs (prod) can't be read",
      ]);
    });

    it("fails for an environment whose pods aren't checked", async () => {
      const world = new World();
      expect(await run(env(), world.io(["--only", "pods:example-app/prod"]))).toBe(1);
    });
  });

  describe("--only disk:<server id>", () => {
    const OWN: CheckEnvironment = {
      key: "example-app/prod",
      hosts: [{ hostname: "example.com", healthPath: "/health" }],
      server: { id: "own-example-app", via: "own-runner" },
    };

    it("checks only that server's disk, locally on its own runner, and manages only its key", async () => {
      const world = new World();
      world.config = config({ environments: [OWN] });
      world.answer("example.com", 503);
      await run(env(), world.io());
      // The main job leaves the disk of a server with its own runner to that runner's job.
      expect(world.sshCalls).toEqual([]);
      expect(world.open().map((issue) => issue.title)).toEqual([
        "OpsCrew check: example-app (prod) answers HTTP 503 on example.com",
      ]);
      world.hostRequests = [];

      world.answer("example.com", 200);
      world.localDisk = df(90);
      world.lastCommit = "2026-01-01T00:00:00.000Z";
      expect(await run(env(), world.io(["--only", "disk:own-example-app"]))).toBe(0);
      expect(world.hostRequests).toEqual([]);
      expect(world.open().map((issue) => issue.title)).toEqual([
        "OpsCrew check: example-app (prod) answers HTTP 503 on example.com",
        "OpsCrew check: example-app (prod) disk over 85% full on own-example-app",
      ]);
    });

    it("reads the disk of a runner machine's server over SSH", async () => {
      const world = new World();
      world.config = config({
        environments: [
          {
            ...PROD,
            server: { id: "own-example-app", secret: "OPSCREW_CHECK_SERVER", via: "runner-host" },
          },
        ],
      });
      world.disks.set(SERVER_HOST, df(99));
      await run(env(), world.io(["--only", "disk:own-example-app"]));
      expect(world.sshCalls).toEqual([{ server: APP_ENTRY, key: SECRETS.sshKey }]);
      expect(world.open()).toHaveLength(1);
    });

    it("reads an extra server's disk from the app server's runner, by its entry in the list", async () => {
      const world = new World();
      world.config = config({
        environments: [
          {
            ...OWN,
            extraServers: [
              {
                id: "hetzner-example-app-data",
                name: "data",
                secret: "OPSCREW_CHECK_SERVER",
                via: "runner-host",
              },
            ],
          },
        ],
      });
      world.disks.set(DATA_ENTRY.host, df(96));
      world.localDisk = df(10);
      const secret = JSON.stringify([DATA_ENTRY]);
      expect(
        await run(
          env({ OPSCREW_CHECK_SERVER: secret }),
          world.io(["--only", "disk:hetzner-example-app-data"]),
        ),
      ).toBe(0);
      expect(world.sshCalls).toEqual([{ server: DATA_ENTRY, key: SECRETS.sshKey }]);
      expect(world.open().map((issue) => issue.title)).toEqual([
        "OpsCrew check: example-app (prod) disk over 95% full on hetzner-example-app-data",
      ]);
      const masks = world.logs.filter((line) => line.startsWith("::add-mask::"));
      expect(masks).toContain(`::add-mask::${DATA_ENTRY.host}`);
      expect(masks).toContain(`::add-mask::${DATA_ENTRY.knownHosts}`);
    });

    it("measures /srv/storage separately when diskPath is set on a storage server (F5)", async () => {
      const world = new World();
      world.config = config({
        environments: [
          {
            ...OWN,
            extraServers: [
              {
                id: "hetzner-example-app-files",
                name: "files",
                secret: "OPSCREW_CHECK_SERVER",
                via: "runner-host",
                diskPath: "/srv/storage",
              },
            ],
          },
        ],
      });
      const rootLowStorageFull = [
        df(20),
        "/dev/sdb 100000000000 96000000000 4000000000 96% /srv/storage",
      ].join("\n");
      world.disks.set(DATA_ENTRY.host, rootLowStorageFull);
      world.localDisk = df(10);
      const filesEntry: ServerEntry = { ...DATA_ENTRY, id: "files" };
      const secret = JSON.stringify([filesEntry]);
      expect(
        await run(
          env({ OPSCREW_CHECK_SERVER: secret }),
          world.io(["--only", "disk:hetzner-example-app-files"]),
        ),
      ).toBe(0);
      expect(world.open().map((issue) => issue.title)).toEqual([
        "OpsCrew check: example-app (prod) disk over 95% full on hetzner-example-app-files",
      ]);
      expect(world.open()[0]?.body).toContain(
        "hetzner-example-app-files (/srv/storage) is 96% full",
      );

      // When only `/` is full and `/srv/storage` is low, the storage volume check closes/stays clear.
      const rootFullStorageLow = [
        df(96),
        "/dev/sdb 100000000000 20000000000 80000000000 20% /srv/storage",
      ].join("\n");
      world.disks.set(DATA_ENTRY.host, rootFullStorageLow);
      expect(
        await run(
          env({ OPSCREW_CHECK_SERVER: secret }),
          world.io(["--only", "disk:hetzner-example-app-files"]),
        ),
      ).toBe(0);
      expect(world.open()).toEqual([]);
    });

    it("parses df lines whose filesystem source contains spaces (C:/Program Files/Git, CIFS) (R2)", async () => {
      const world = new World();
      world.config = config({
        environments: [
          {
            ...OWN,
            extraServers: [
              {
                id: "hetzner-example-app-files",
                name: "files",
                secret: "OPSCREW_CHECK_SERVER",
                via: "runner-host",
                diskPath: "/srv/storage",
              },
            ],
          },
        ],
      });
      world.disks.set(
        DATA_ENTRY.host,
        [
          "Filesystem 1-blocks Used Available Capacity Mounted on",
          "C:/Program Files/Git 100000000000 20000000000 80000000000 20% /",
          "//nas.local/my share 100000000000 96000000000 4000000000 96% /srv/storage",
        ].join("\n"),
      );
      world.localDisk = df(10);
      const filesEntry: ServerEntry = { ...DATA_ENTRY, id: "files" };
      expect(
        await run(
          env({ OPSCREW_CHECK_SERVER: JSON.stringify([filesEntry]) }),
          world.io(["--only", "disk:hetzner-example-app-files"]),
        ),
      ).toBe(0);
      expect(world.open().map((issue) => issue.title)).toEqual([
        "OpsCrew check: example-app (prod) disk over 95% full on hetzner-example-app-files",
      ]);
      expect(world.open()[0]?.body).toContain(
        "hetzner-example-app-files (/srv/storage) is 96% full",
      );
    });

    it("refuses a server check.json doesn't list", async () => {
      const world = new World();
      expect(await run(env(), world.io(["--only", "disk:other"]))).toBe(1);
      expect(world.logs.at(-1)).toContain("--only takes disk:<server id>");
    });
  });

  it("reads every page of open issues, and opens no duplicate of an issue past the first 100", async () => {
    const world = new World();
    // 160 other open items with the label: pull requests, and issues without a marker.
    for (let n = 2; n <= 161; n++) {
      world.issues.push({
        number: n,
        title: `Something else ${n}`,
        body: "Not the check's.",
        state: "open",
        created_at: START.toISOString(),
        labels: ["opscrew-check"],
        comments: [],
        pullRequest: n % 2 === 0,
      });
    }
    world.answer("example.com", 503);
    await run(env(), world.io());
    expect(world.pagesRead).toEqual([1, 2]);
    const opened = world.issues.filter((issue) => issue.body.includes("opscrew-check:"));
    expect(opened.map((issue) => issue.number)).toEqual([1, 162]);

    // The check's issue is now the 162nd open item, on the second page.
    world.pagesRead = [];
    world.later(15);
    await run(env(), world.io());
    expect(world.pagesRead).toEqual([1, 2]);
    expect(world.issues).toHaveLength(162);
    expect(world.issues[161]?.comments).toEqual([]);

    world.answer("example.com", 200);
    await run(env(), world.io());
    expect(world.issues[161]?.state_reason).toBe("completed");
  });

  it("reads one page when it holds fewer than 100", async () => {
    const world = new World();
    await run(env(), world.io());
    expect(world.pagesRead).toEqual([1]);
  });

  it("exits 1 when GitHub's API fails, naming only the status", async () => {
    const world = new World();
    world.failCreate = true;
    world.answer("example.com", 500);
    expect(await run(env(), world.io())).toBe(1);
    expect(world.logs).toContain("::error::GitHub's API answered HTTP 500 to POST /issues.");
  });

  it("skips a server whose secret is missing, and says which", async () => {
    const world = new World();
    await run(env({ OPSCREW_CHECK_SERVER: undefined }), world.io());
    expect(world.sshCalls).toEqual([]);
    expect(world.logs).toContainEqual(
      expect.stringContaining("the secret OPSCREW_CHECK_SERVER is missing"),
    );
  });

  it("skips a server the secret's list has no entry for, and a secret that is no list", async () => {
    for (const secret of [JSON.stringify([DATA_ENTRY]), JSON.stringify(REACH)]) {
      const world = new World();
      await run(env({ OPSCREW_CHECK_SERVER: secret }), world.io());
      expect(world.sshCalls).toEqual([]);
      expect(world.logs).toContainEqual(
        expect.stringContaining(
          "the secret OPSCREW_CHECK_SERVER is missing, has no entry for the server app or is not in the form OpsCrew writes",
        ),
      );
    }
  });
});

/**
 * The lines CHECK_COMMAND prints about `app`'s scheduled snapshots, after `df`'s, for a log of
 * `lines` (the real shell's are checked against {@link scheduledLog} below).
 */
function scheduled(app: string, at: Date, lines: readonly string[], running = false): string {
  const { id, after } = scheduledLog(lines);
  return [
    `scheduled ${app} at ${Math.floor(at.getTime() / 1000)}`,
    ...(id === undefined ? [] : [`scheduled ${app} id ${id}`]),
    `scheduled ${app} after ${after.length}`,
    ...(running ? [`scheduled ${app} running`] : []),
    "",
  ].join("\n");
}

describe("scheduled snapshots", () => {
  const ID = "20261028T030000Z";
  const RAN = new Date("2026-10-28T03:04:00.000Z");
  const SCHEDULED: CheckEnvironment = {
    ...PROD,
    snapshots: { app: "example-app", servers: ["hetzner-example-app"] },
  };
  const KEY = "example-app/prod/snapshot/hetzner-example-app";

  it("reads a log's last id and the lines after it, and fails unless nothing follows the id", () => {
    const failed = (lines: string[]) => {
      const { id, after } = scheduledLog(lines);
      return scheduledFailed({ ...(id === undefined ? {} : { id }), after: after.length });
    };
    expect(scheduledLog(["web was left out of the scheduled snapshot", ID])).toEqual({
      id: ID,
      after: [],
    });
    expect(failed(["web was left out of the scheduled snapshot", ID])).toBe(false);
    expect(failed([ID, "  ", ""])).toBe(false);
    expect(scheduledLog(["web was left out", "", "OpsCrew took no snapshot."])).toEqual({
      after: ["web was left out", "OpsCrew took no snapshot."],
    });
    expect(failed(["web was left out", "OpsCrew took no snapshot."])).toBe(true);
    expect(failed([])).toBe(true);
    expect(scheduledLog([ID, "the upload failed", "  exit 1 "])).toEqual({
      id: ID,
      after: ["the upload failed", "  exit 1 "],
    });
    expect(failed([ID, "the upload failed"])).toBe(true);
    // An older run's id further up: the last id counts.
    expect(failed(["20261021T030000Z", "failed", ID])).toBe(false);
  });

  it("opens an issue for a failed scheduled snapshot, changes it when only the copy off the server fails, and closes it once one succeeds", async () => {
    const world = new World();
    world.config = config({ environments: [SCHEDULED] });
    world.disks.set(SERVER_HOST, `${df(40)}${scheduled("example-app", RAN, ["no space"])}`);
    expect(await run(env(), world.io())).toBe(0);
    // One read for the disk and the snapshot.
    expect(world.sshCalls).toHaveLength(1);
    const [issue] = world.open();
    expect(issue?.title).toBe(
      "OpsCrew check: example-app (prod) scheduled snapshot failed on hetzner-example-app",
    );
    expect(issue?.body).toContain(`<!-- opscrew-check:${KEY} -->`);
    expect(issue?.body).toContain(
      "The last scheduled snapshot of example-app on the server hetzner-example-app failed, at 2026-10-28 03:04 UTC: OpsCrew took no snapshot.",
    );
    expect(issue?.body).toContain("run `npx opscrew status` in this repository");

    world.disks.set(
      SERVER_HOST,
      `${df(40)}${scheduled("example-app", RAN, [ID, "the upload failed"])}`,
    );
    await run(env(), world.io());
    expect(issue?.title).toBe(
      "OpsCrew check: example-app (prod) scheduled snapshot's off-server copy failed on hetzner-example-app",
    );
    expect(issue?.comments).toEqual([
      expect.stringContaining(
        `The scheduled snapshot ${ID} of example-app, due at 2026-10-28 03:00 UTC, was taken on the server hetzner-example-app, but its copy off the server failed, at 2026-10-28 03:04 UTC.`,
      ),
    ]);

    // While one is being taken, the issue stays as it is.
    world.disks.set(SERVER_HOST, `${df(40)}${scheduled("example-app", RAN, [], true)}`);
    await run(env(), world.io());
    expect(world.open()).toEqual([issue]);
    expect(world.summaries.at(-1)).toContain(`- ${KEY}: not checked (see the log)`);

    world.disks.set(SERVER_HOST, `${df(40)}${scheduled("example-app", RAN, [ID])}`);
    await run(env(), world.io());
    expect(world.open()).toEqual([]);
    expect(issue?.state_reason).toBe("completed");
    expect(world.summaries.at(-1)).toContain(`- ${KEY}: passed`);
  });

  it("reads only its app's lines, and counts a server without its log as not checked", async () => {
    const world = new World();
    world.config = config({ environments: [SCHEDULED] });
    world.disks.set(SERVER_HOST, `${df(40)}${scheduled("example-app-admin", RAN, ["failed"])}`);
    await run(env(), world.io());
    expect(world.open()).toEqual([]);
    expect(world.logs).toContain(
      "hetzner-example-app: no scheduled snapshot of example-app is recorded there yet.",
    );
    expect(world.summaries.at(-1)).toContain(`- ${KEY}: not checked (see the log)`);
    expect(world.summaries.at(-1)).toContain("- example-app/prod/disk/hetzner-example-app: passed");
  });

  it("reads an id that is no scheduled snapshot's, or no count of lines, as a form it cannot read", async () => {
    for (const lines of [
      `scheduled example-app id ${SECRETS.inBody}\nscheduled example-app after 0\n`,
      "scheduled example-app after many\n",
    ]) {
      const world = new World();
      world.config = config({ environments: [SCHEDULED] });
      world.disks.set(SERVER_HOST, `${df(40)}scheduled example-app at 1761620640\n${lines}`);
      await run(env(), world.io());
      expect(world.open()).toEqual([]);
      expect(world.logs).toContain(
        "::warning::The server hetzner-example-app answered about example-app's snapshots in a form the check cannot read.",
      );
      expect(world.summaries.at(-1)).toContain(`- ${KEY}: not checked (see the log)`);
      expect(world.texts().join("\n")).not.toContain(SECRETS.inBody);
    }
  });

  it("says why a server whose check key predates the snapshot check is not checked", async () => {
    const world = new World();
    world.config = config({ environments: [SCHEDULED] });
    // An older OpsCrew's key line runs only df.
    world.disks.set(SERVER_HOST, df(40).replace("scheduled\n", ""));
    await run(env(), world.io());
    expect(world.open()).toEqual([]);
    expect(world.logs).toContain(
      "::warning::The server hetzner-example-app was set up before the scheduled check read snapshots: its check key reads only the disk, so its scheduled snapshots are not checked. `npx opscrew provision` gives the app's server and the servers you own the new key line; another server OpsCrew created gets it when it is created again.",
    );
    expect(world.summaries.at(-1)).toContain(`- ${KEY}: not checked (see the log)`);
    expect(world.summaries.at(-1)).toContain("- example-app/prod/disk/hetzner-example-app: passed");
  });

  it("reads a server once for its disk and every environment's snapshots on it, extra servers included", async () => {
    const world = new World();
    const data = {
      id: "hetzner-example-app-data",
      name: "data",
      secret: "OPSCREW_CHECK_SERVER",
      via: "github",
    } as const;
    world.config = config({
      environments: [
        {
          ...PROD,
          extraServers: [data],
          snapshots: { app: "example-app", servers: ["hetzner-example-app", data.id] },
        },
        // Staging on the same server: prod checks its disk, staging only its snapshots.
        {
          key: "example-app/staging",
          hosts: [{ hostname: "staging.example.com", healthPath: "/health" }],
          snapshots: { app: "example-app-staging", servers: ["hetzner-example-app"] },
        },
      ],
    });
    world.disks.set(
      SERVER_HOST,
      `${df(40)}${scheduled("example-app", RAN, [ID])}${scheduled("example-app-staging", RAN, ["failed"])}`,
    );
    world.disks.set(DATA_ENTRY.host, `${df(40)}${scheduled("example-app", RAN, ["failed"])}`);
    await run(env({ OPSCREW_CHECK_SERVER: JSON.stringify([APP_ENTRY, DATA_ENTRY]) }), world.io());
    expect(world.sshCalls.map((call) => call.server)).toEqual([APP_ENTRY, DATA_ENTRY]);
    expect(world.open().map((issue) => issue.title)).toEqual([
      "OpsCrew check: example-app (prod) scheduled snapshot failed on hetzner-example-app-data",
      "OpsCrew check: example-app (staging) scheduled snapshot failed on hetzner-example-app",
    ]);
  });

  it("checks the snapshots of a server with its own runner in that runner's job only", async () => {
    const world = new World();
    world.config = config({
      environments: [
        {
          ...PROD,
          server: { id: "own-example-app", via: "own-runner" },
          snapshots: { app: "example-app", servers: ["own-example-app"] },
        },
      ],
    });
    world.localDisk = `${df(40)}${scheduled("example-app", RAN, ["failed"])}`;
    await run(env(), world.io());
    expect(world.open()).toEqual([]);
    await run(env(), world.io(["--only", "disk:own-example-app"]));
    expect(world.open().map((issue) => issue.title)).toEqual([
      "OpsCrew check: example-app (prod) scheduled snapshot failed on own-example-app",
    ]);
  });

  it("never lets what the log says reach any text", async () => {
    const world = new World();
    world.config = webhookConfig("slack");
    world.config.environments = [SCHEDULED];
    const said = `upload to https://${SERVER_HOST}/bucket failed: ${SECRETS.inBody}`;
    world.disks.set(SERVER_HOST, `${df(40)}${scheduled("example-app", RAN, [ID, said])}`);
    await run(env(), world.io());
    expect(world.open()).toHaveLength(1);
    expect(world.posts).toHaveLength(1);
    const texts = world.texts().join("\n");
    for (const value of [SECRETS.inBody, SERVER_HOST, "upload to", "bucket"]) {
      expect(texts).not.toContain(value);
    }
  });
});

/**
 * The line CHECK_COMMAND prints about `app`'s scheduled restore drills, after its snapshots': the
 * end and result of the last scheduled drill that ran, or nothing after `drill` when none has.
 */
function drilled(app: string, last?: { end: Date; result: string }): string {
  return `scheduled ${app} drill${last === undefined ? "" : ` ${last.end.toISOString().replace(/\.\d{3}Z$/, "Z")} ${last.result}`}\n`;
}

describe("scheduled restore drills", () => {
  const RAN = new Date("2026-10-28T03:04:00.000Z");
  const SNAPSHOT = scheduled("example-app", RAN, ["20261028T000000Z"]);
  const DRILLED = (every: "weekly" | "daily" = "weekly"): CheckEnvironment => ({
    ...PROD,
    snapshots: {
      app: "example-app",
      servers: ["hetzner-example-app"],
      drill: { server: "hetzner-example-app", every },
    },
  });
  const KEY = "example-app/prod/drill/hetzner-example-app";
  const daysAgo = (days: number, hours = 0) =>
    new Date(START.getTime() - days * 86_400_000 - hours * 3_600_000);
  const world = (answer: string, every: "weekly" | "daily" = "weekly") => {
    const w = new World();
    w.config = config({ environments: [DRILLED(every)] });
    w.disks.set(SERVER_HOST, `${df(40)}${SNAPSHOT}${answer}`);
    return w;
  };

  it("passes a healthy drill within twice its schedule, in the same read as the snapshot", async () => {
    const w = world(drilled("example-app", { end: daysAgo(13, 23), result: "healthy" }));
    expect(await run(env(), w.io())).toBe(0);
    expect(w.sshCalls).toHaveLength(1);
    expect(w.open()).toEqual([]);
    expect(w.summaries.at(-1)).toContain(`- ${KEY}: passed`);
    expect(w.summaries.at(-1)).toContain("- example-app/prod/snapshot/hetzner-example-app: passed");
  });

  it.each([
    ["not-restored", "the snapshot did not restore."],
    [
      "unhealthy",
      "the app did not become healthy on the restored data, with no internet and none of production's .env values.",
    ],
    ["failed", "the copy could not be made, cut off from the internet or started."],
  ])("opens an issue for a %s drill, with its fixed sentence", async (result, sentence) => {
    const w = world(drilled("example-app", { end: daysAgo(1), result }));
    await run(env(), w.io());
    const [issue] = w.open();
    expect(issue?.title).toBe(
      "OpsCrew check: example-app (prod) scheduled restore drill failed on hetzner-example-app",
    );
    expect(issue?.body).toContain(`<!-- opscrew-check:${KEY} -->`);
    expect(issue?.body).toContain(
      `The last scheduled restore drill of example-app on the server hetzner-example-app failed, at 2026-10-27 12:00 UTC: ${sentence}`,
    );
    expect(issue?.body).toContain("npx opscrew status");
  });

  it("opens an issue when no drill ran within twice the schedule, and closes it once one passes", async () => {
    const w = world(drilled("example-app", { end: daysAgo(14, 2), result: "healthy" }));
    await run(env(), w.io());
    const [issue] = w.open();
    expect(issue?.title).toBe(
      "OpsCrew check: example-app (prod) no scheduled restore drill on hetzner-example-app",
    );
    expect(issue?.body).toContain(
      "No scheduled restore drill of example-app has run on the server hetzner-example-app since 2026-10-14 10:00 UTC, more than twice its weekly schedule: each was skipped or did not start.",
    );
    w.disks.set(
      SERVER_HOST,
      `${df(40)}${SNAPSHOT}${drilled("example-app", { end: daysAgo(0, 1), result: "healthy" })}`,
    );
    await run(env(), w.io());
    expect(w.open()).toEqual([]);

    // Daily: twice its schedule is two days.
    const daily = world(drilled("example-app", { end: daysAgo(2, 2), result: "healthy" }), "daily");
    await run(env(), daily.io());
    expect(daily.open().map((each) => each.title)).toEqual([
      "OpsCrew check: example-app (prod) no scheduled restore drill on hetzner-example-app",
    ]);
  });

  it("never opens an issue for a skip, and counts a server where none ran yet, or an older key, as not checked", async () => {
    // Skips never reach the check: only drills that ran are printed.
    const none = world(drilled("example-app"));
    await run(env(), none.io());
    expect(none.open()).toEqual([]);
    expect(none.logs).toContain(
      "hetzner-example-app: no scheduled restore drill of example-app has run there yet.",
    );
    expect(none.summaries.at(-1)).toContain(`- ${KEY}: not checked (see the log)`);

    const older = world("");
    await run(env(), older.io());
    expect(older.open()).toEqual([]);
    expect(older.logs).toContain(
      "::warning::The server hetzner-example-app was set up before the scheduled check read restore drills, so its drills are not checked. `npx opscrew provision` gives the app's server and the servers you own the new key line; another server OpsCrew created gets it when it is created again.",
    );
    expect(older.summaries.at(-1)).toContain(`- ${KEY}: not checked (see the log)`);
  });

  describe("when none ran yet, from the later of the schedule's time and the oldest scheduled snapshot's", () => {
    /** The line `since <seconds>` CHECK_COMMAND prints after the drill's. */
    const since = (at: Date) => `scheduled example-app since ${Math.floor(at.getTime() / 1000)}\n`;

    it("opens no issue for drills just turned on, though snapshots ran for weeks before", async () => {
      // Snapshots ran every week: the newest is today's, so the line says the schedule's time.
      const w = world(`${drilled("example-app")}${since(daysAgo(0, 3))}`);
      await run(env(), w.io());
      expect(w.open()).toEqual([]);
      expect(w.logs).toContain(
        "hetzner-example-app: no scheduled restore drill of example-app has run there yet.",
      );
      expect(w.summaries.at(-1)).toContain(`- ${KEY}: not checked (see the log)`);
    });

    it("opens the issue once twice the schedule and an hour passed with no drill, snapshots still running", async () => {
      // START is 2026-10-28 12:00 UTC: twice a weekly schedule and an hour before it is 10-14 11:00.
      const w = world(`${drilled("example-app")}${since(daysAgo(14, 2))}`);
      await run(env(), w.io());
      const [issue] = w.open();
      expect(issue?.title).toBe(
        "OpsCrew check: example-app (prod) no scheduled restore drill on hetzner-example-app",
      );
      expect(issue?.body).toContain(
        "No scheduled restore drill of example-app has run on the server hetzner-example-app since 2026-10-14 10:00 UTC, when its weekly schedule had a scheduled snapshot to restore, more than twice the schedule ago: each drill was skipped or did not start.",
      );
      // Just within twice the schedule and an hour: not yet.
      const young = world(`${drilled("example-app")}${since(daysAgo(14, 0))}`);
      await run(env(), young.io());
      expect(young.open()).toEqual([]);
      // Daily: twice its schedule is two days.
      const daily = world(`${drilled("example-app")}${since(daysAgo(2, 2))}`, "daily");
      await run(env(), daily.io());
      expect(daily.open().map((each) => each.title)).toEqual([
        "OpsCrew check: example-app (prod) no scheduled restore drill on hetzner-example-app",
      ]);
    });

    it("opens no issue once a drill ran, whatever the line says", async () => {
      const w = world(
        `${drilled("example-app", { end: daysAgo(1), result: "healthy" })}${since(daysAgo(30))}`,
      );
      await run(env(), w.io());
      expect(w.open()).toEqual([]);
      expect(w.summaries.at(-1)).toContain(`- ${KEY}: passed`);
    });

    it("reads a line in another form as none", async () => {
      const w = world(`${drilled("example-app")}scheduled example-app since 1e9\n`);
      await run(env(), w.io());
      expect(w.open()).toEqual([]);
    });
  });

  it("reads a line in another form as one it cannot read, and never lets it reach any text", async () => {
    const w = world(`scheduled example-app drill 2026-10-27T12:00:00Z ${SECRETS.inBody}\n`);
    await run(env(), w.io());
    expect(w.open()).toEqual([]);
    expect(w.logs).toContain(
      "::warning::The server hetzner-example-app answered about example-app's restore drills in a form the check cannot read.",
    );
    expect(w.texts().join("\n")).not.toContain(SECRETS.inBody);
  });

  it("checks no drill without a drill schedule", async () => {
    const w = new World();
    w.config = config({
      environments: [
        { ...PROD, snapshots: { app: "example-app", servers: ["hetzner-example-app"] } },
      ],
    });
    w.disks.set(SERVER_HOST, `${df(40)}${SNAPSHOT}${drilled("example-app")}`);
    await run(env(), w.io());
    expect(w.summaries.at(-1)).not.toContain(KEY);
    expect(w.logs.join("\n")).not.toContain("restore drill");
  });
});

/** The line CHECK_COMMAND prints about `app`'s latest unresolved controller alert. */
function controllerLine(
  app: string,
  alert?: { at: string; controller: "crash-loop" | "autoscale" | "pool"; action: string },
): string {
  return `scheduled ${app} controller${alert === undefined ? "" : ` ${alert.at} ${alert.controller} ${alert.action}`}\n`;
}

describe("scaling controller alerts", () => {
  const KEY = "example-app/prod/controller/hetzner-example-app";

  function world(line: string): World {
    const w = new World();
    w.config = config({
      webhook: "slack",
      environments: [
        { ...PROD, controller: { app: "example-app", server: "hetzner-example-app" } },
      ],
    });
    w.disks.set(SERVER_HOST, `${df(40)}${line}`);
    return w;
  }

  it.each([
    [
      "crash-loop",
      "rollback-once",
      "OpsCrew check: example-app (prod) crash-loop controller rolled back after a crash loop on hetzner-example-app",
    ],
    [
      "crash-loop",
      "stop-schema-unknown",
      "OpsCrew check: example-app (prod) crash-loop controller stopped rollback (unknown schema compatibility) on hetzner-example-app",
    ],
    [
      "crash-loop",
      "stop-invalid-target",
      "OpsCrew check: example-app (prod) crash-loop controller stopped rollback (invalid rollback target) on hetzner-example-app",
    ],
    [
      "crash-loop",
      "disarmed",
      "OpsCrew check: example-app (prod) crash-loop controller saw a new crash loop while disarmed on hetzner-example-app",
    ],
    [
      "crash-loop",
      "already-rolled-back",
      "OpsCrew check: example-app (prod) crash-loop controller stopped rollback (release already rolled back once) on hetzner-example-app",
    ],
    [
      "crash-loop",
      "rollback-failed",
      "OpsCrew check: example-app (prod) crash-loop controller couldn't finish its rollback on hetzner-example-app",
    ],
    [
      "crash-loop",
      "recipe-changed",
      "OpsCrew check: example-app (prod) crash-loop controller refused to run (recipe hash changed) on hetzner-example-app",
    ],
    [
      "autoscale",
      "refused-state",
      "OpsCrew check: example-app (prod) autoscale controller refused to act (unreachable copy or invalid state) on hetzner-example-app",
    ],
    [
      "autoscale",
      "refused-budget",
      "OpsCrew check: example-app (prod) autoscale controller refused to scale out (monthly budget cap) on hetzner-example-app",
    ],
  ] as const)(
    "opens a GitHub issue and posts to the webhook for %s %s",
    async (controller, action, expectedTitle) => {
      const w = world(
        controllerLine("example-app", { at: "2026-10-28T11:30:00Z", controller, action }),
      );
      expect(await run(env(), w.io())).toBe(0);
      const [issue] = w.open();
      expect(issue?.title).toBe(expectedTitle);
      expect(issue?.body).toContain(`<!-- opscrew-check:${KEY} -->`);
      expect(issue?.body).toContain(
        `The ${controller} controller of example-app on the server hetzner-example-app at 2026-10-28 11:30 UTC:`,
      );
      expect(issue?.body).toContain("npx opscrew rollback --env <env> --resume");
      expect(w.posts).toHaveLength(1);
    },
  );

  it.each([
    [
      "refused-state",
      "has a server on demand that needs a look",
      "couldn't make, check or delete a server on demand for 10 minutes. A server it made costs money until it is deleted.",
    ],
    [
      "refused-budget",
      "refused to make a server on demand (its price)",
      "made no server on demand, because its price is above the one you approved, is in another currency or can't be read.",
    ],
    [
      "recipe-changed",
      "refused to run (recipe hash changed)",
      "refused to run because its installed recipe file no longer matches the approved SHA-256 hash.",
    ],
  ])("says what is wrong with the servers on demand for %s", async (action, title, what) => {
    const w = world(
      controllerLine("example-app", { at: "2026-10-28T11:30:00Z", controller: "pool", action }),
    );
    expect(await run(env(), w.io())).toBe(0);
    const [issue] = w.open();
    expect(issue?.title).toBe(
      `OpsCrew check: example-app (prod) pool controller ${title} on hetzner-example-app`,
    );
    expect(issue?.body).toContain(what);
    expect(issue?.body).toContain("npx opscrew status");
    expect(issue?.body).not.toContain("--resume");
  });

  it("updates the open issue when the alert escalates and closes it when resolved", async () => {
    const w = world(
      controllerLine("example-app", {
        at: "2026-10-28T11:30:00Z",
        controller: "crash-loop",
        action: "rollback-once",
      }),
    );
    await run(env(), w.io());
    expect(w.open()).toHaveLength(1);

    // Escalation to disarmed comments on and updates the existing issue.
    w.disks.set(
      SERVER_HOST,
      `${df(40)}${controllerLine("example-app", {
        at: "2026-10-28T11:45:00Z",
        controller: "crash-loop",
        action: "disarmed",
      })}`,
    );
    await run(env(), w.io());
    expect(w.open()).toHaveLength(1);
    expect(w.open()[0]?.title).toContain("saw a new crash loop while disarmed");
    expect(w.open()[0]?.comments).toHaveLength(1);

    // Resolution (empty controller line) closes the issue and notifies webhook.
    w.disks.set(SERVER_HOST, `${df(40)}${controllerLine("example-app")}`);
    await run(env(), w.io());
    expect(w.open()).toEqual([]);
    expect(w.posts).toHaveLength(2);
  });

  it("warns without closing an open issue when the server's check key predates controller alerts", async () => {
    const w = world("");
    expect(await run(env(), w.io())).toBe(0);
    expect(w.open()).toEqual([]);
    expect(w.logs).toContain(
      "::warning::The server hetzner-example-app was set up before the scheduled check read controller alerts, so its controllers are not checked. `npx opscrew provision` gives the app's server and the servers you own the new key line; another server OpsCrew created gets it when it is created again.",
    );
  });

  it("rejects malformed controller output and never leaks secrets into issues or logs", async () => {
    const w = world(
      `scheduled example-app controller 2026-10-28T11:30:00Z crash-loop ${SECRETS.inBody}\n`,
    );
    expect(await run(env(), w.io())).toBe(0);
    expect(w.open()).toEqual([]);
    expect(w.logs).toContain(
      "::warning::The server hetzner-example-app answered about example-app's controllers in a form the check cannot read.",
    );
    expect(w.texts().join("\n")).not.toContain(SECRETS.inBody);
  });
});

/** The lines a key that reads the controllers' runs adds about example-app. */
function runLines(now: number, ...runs: string[]): string {
  return [`runs ${now}`, ...runs.map((run) => `run ${run}`)]
    .map((line) => `scheduled example-app ${line}\n`)
    .join("");
}

describe("a controller that doesn't run, or only waits (ADR 0042, one hold, point 3)", () => {
  const KEY = "example-app/prod/controller-run/hetzner-example-app";
  /** 2026-10-28 11:30 UTC on the server's clock. */
  const NOW = Date.UTC(2026, 9, 28, 11, 30) / 1000;

  function world(lines: string): World {
    const w = new World();
    w.config = config({
      environments: [
        { ...PROD, controller: { app: "example-app", server: "hetzner-example-app" } },
      ],
    });
    w.disks.set(SERVER_HOST, `${df(40)}${controllerLine("example-app")}${lines}`);
    return w;
  }

  it("passes controllers that ran in the last 10 minutes and don't wait for long", async () => {
    const w = world(
      runLines(
        NOW,
        `crash-loop ${NOW - 600} ok ${NOW - 90_000}`,
        `autoscale ${NOW - 40} held ${NOW - 1800}`,
      ),
    );
    expect(await run(env(), w.io())).toBe(0);
    expect(w.open()).toEqual([]);
    expect(w.summaries.at(-1)).toContain(KEY);
  });

  it("opens an issue for one that hasn't run for over 10 minutes, and closes it once it runs", async () => {
    const w = world(runLines(NOW, `crash-loop ${NOW - 840} ok ${NOW - 9000}`));
    await run(env(), w.io());
    expect(w.open()).toHaveLength(1);
    expect(w.open()[0]?.title).toBe(
      "OpsCrew check: example-app (prod) crash-loop controller doesn't run on hetzner-example-app",
    );
    expect(w.open()[0]?.body).toContain(
      "The crash-loop controller of example-app on the server hetzner-example-app last ran at 2026-10-28 11:16 UTC, 14 minutes before the check looked. It should run every minute.",
    );
    expect(w.open()[0]?.body).toContain("npx opscrew provision");
    w.disks.set(
      SERVER_HOST,
      `${df(40)}${controllerLine("example-app")}${runLines(NOW, `crash-loop ${NOW} ok ${NOW}`)}`,
    );
    await run(env(), w.io());
    expect(w.open()).toEqual([]);
  });

  it.each([
    ["busy", "a deploy, a snapshot or another command has the app's lock"],
    ["held", "a restore, a rotation, a move or a promotion holds the app"],
    ["locked", "the app's encrypted data is locked"],
    ["canary", "a canary release is running"],
    ["paused", "deploys are paused"],
    ["unlisted", "the provider's list of its servers on demand hasn't been read yet"],
    ["failed", "its runs end with an error"],
  ])("opens an issue for one that has said %s for over 30 minutes", async (why, words) => {
    const w = world(
      runLines(NOW, `autoscale ${NOW - 20} ${why} ${NOW - 1801}`, `crash-loop ${NOW} ok ${NOW}`),
    );
    await run(env(), w.io());
    expect(w.open()).toHaveLength(1);
    expect(w.open()[0]?.title).toBe(
      "OpsCrew check: example-app (prod) autoscale controller has done nothing for over 30 minutes on hetzner-example-app",
    );
    expect(w.open()[0]?.body).toContain(
      `The autoscale controller of example-app on the server hetzner-example-app has done nothing since 2026-10-28 10:59 UTC: ${words}.`,
    );
  });

  it("says both when two controllers are held up, in one issue", async () => {
    const w = world(
      runLines(NOW, `autoscale ${NOW - 700} ok ${NOW}`, `crash-loop ${NOW} held ${NOW - 7200}`),
    );
    await run(env(), w.io());
    expect(w.open()).toHaveLength(1);
    expect(w.open()[0]?.title).toContain("autoscale controller doesn't run");
    expect(w.open()[0]?.body).toContain("has done nothing since 2026-10-28 09:30 UTC");
  });

  it("doesn't alert for an app stopped on purpose, or for a refusal, which has its own alert", async () => {
    const stopped = world(
      `${runLines(NOW, `crash-loop ${NOW - 9000} ok ${NOW}`)}scheduled example-app stopped 2026-10-28T09:00:00Z\n`,
    );
    await run(env(), stopped.io());
    expect(stopped.open()).toEqual([]);
    for (const why of ["stopped", "refused", "new"]) {
      const w = world(runLines(NOW, `autoscale ${NOW} ${why} ${NOW - 90_000}`));
      await run(env(), w.io());
      expect(w.open()).toEqual([]);
    }
  });

  it("says nothing of a controller that didn't run yet since the server started", async () => {
    /** The server's clock, and for how many seconds it has run. */
    const lines = (uptime: number, ...runs: string[]) =>
      runLines(NOW, ...runs).replace(`runs ${NOW}`, `runs ${NOW} ${uptime}`);
    const off = `crash-loop ${NOW - 7200} ok ${NOW - 9000}`;
    const w = world(lines(45, off, `autoscale ${NOW - 7200} held ${NOW - 9000}`));
    expect(await run(env(), w.io())).toBe(0);
    expect(w.open()).toEqual([]);
    expect(w.logs.join("\n")).toContain("hetzner-example-app started less than 10 minutes ago");
    // Nor does it close what was open before.
    for (const uptime of [600, 599]) {
      w.disks.set(SERVER_HOST, `${df(40)}${controllerLine("example-app")}${lines(uptime, off)}`);
      await run(env(), w.io());
      expect(w.open()).toHaveLength(1);
      expect(w.open()[0]?.comments).toEqual([]);
    }
    // One that ran again since then is judged as ever.
    w.disks.set(
      SERVER_HOST,
      `${df(40)}${controllerLine("example-app")}${lines(120, `crash-loop ${NOW - 20} ok ${NOW - 60}`)}`,
    );
    await run(env(), w.io());
    expect(w.open()).toEqual([]);
    // A server that starts again and again never gives it the time, so a day ends the wait.
    w.disks.set(
      SERVER_HOST,
      `${df(40)}${controllerLine("example-app")}${lines(45, `crash-loop ${NOW - 86_401} ok ${NOW - 90_000}`)}`,
    );
    await run(env(), w.io());
    expect(w.open().map((issue) => issue.title)).toEqual([
      "OpsCrew check: example-app (prod) crash-loop controller doesn't run on hetzner-example-app",
    ]);
  });

  it("still alerts for the servers on demand of a stopped app, which cost money while they stay", async () => {
    const w = world(
      `${runLines(NOW, `crash-loop ${NOW - 9000} ok ${NOW}`, `pool ${NOW - 840} ok ${NOW}`)}scheduled example-app stopped 2026-10-28T09:00:00Z\n`,
    );
    await run(env(), w.io());
    expect(w.open()).toHaveLength(1);
    expect(w.open()[0]?.title).toContain("pool controller doesn't run");
    expect(w.open()[0]?.body).not.toContain("crash-loop");
  });

  it("leaves an open issue alone when the key or the controllers are an older OpsCrew's", async () => {
    const w = world(runLines(NOW, `crash-loop ${NOW - 840} ok ${NOW}`));
    await run(env(), w.io());
    for (const lines of ["", runLines(NOW)]) {
      w.disks.set(SERVER_HOST, `${df(40)}${controllerLine("example-app")}${lines}`);
      expect(await run(env(), w.io())).toBe(0);
      expect(w.open()).toHaveLength(1);
      expect(w.logs.join("\n")).toContain("`npx opscrew provision`");
    }
  });

  it("asks the server's own runner for the runs only where a controller is on", async () => {
    const w = new World();
    const server: CheckEnvironment["server"] = { id: "own-example-app", via: "own-runner" };
    const only = ["--only", "disk:own-example-app"];
    w.localDisk = `${df(40)}${runLines(NOW, `crash-loop ${NOW - 840} ok ${NOW}`)}`;
    w.config = config({ environments: [{ ...PROD, server }] });
    await run(env(), w.io(only));
    expect(w.open()).toEqual([]);
    const controller = { app: "example-app", server: "own-example-app" };
    w.config = config({ environments: [{ ...PROD, server, controller }] });
    await run(env(), w.io(only));
    expect(w.localStandby).toEqual([false, true]);
    expect(w.open()[0]?.title).toContain("crash-loop controller doesn't run on own-example-app");
  });

  it("takes a promotion's marker for no stop, so one left half way doesn't silence the check", async () => {
    const dir = await mkdtemp(join(tmpdir(), "opscrew-check-stopped-"));
    try {
      const stoppedAt = "2025-10-28T11:30:00Z";
      const by = { shop: "promotion-db", blog: "local-0123456789ab", wiki: "move-cloudflare" };
      for (const [app, runId] of Object.entries(by)) {
        await mkdir(join(dir, "apps", app), { recursive: true });
        await writeFile(join(dir, "apps", app, ".stopped"), JSON.stringify({ stoppedAt, runId }));
      }
      const root = spawnSync("sh", ["-c", 'cd "$1" && pwd', "sh", dir], {
        encoding: "utf8",
      }).stdout.trim();
      const stopped = (command: string) => {
        const run = spawnSync("sh", ["-c", command.replaceAll("/srv/apps", `${root}/apps`)], {
          encoding: "utf8",
        });
        expect(run.status, run.stderr).toBe(0);
        return run.stdout.split("\n").filter((line) => line.includes(" stopped"));
      };
      const others = [`scheduled blog stopped ${stoppedAt}`, `scheduled wiki stopped ${stoppedAt}`];
      expect(stopped(STANDBY_CHECK_COMMAND).sort()).toEqual([
        others[0],
        "scheduled shop stopped",
        others[1],
      ]);
      // The command that servers without a standby or a controller have is the one they had.
      expect(stopped(CHECK_COMMAND)).toContain(`scheduled shop stopped ${stoppedAt}`);
      expect(CHECK_COMMAND).not.toContain("promotion");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("reads only lines in the controllers' own form, with the server's own clock", async () => {
    const dir = await mkdtemp(join(tmpdir(), "opscrew-check-runs-"));
    try {
      const write = async (path: string, text: string) => {
        await mkdir(join(dir, path, ".."), { recursive: true });
        await writeFile(join(dir, path), text);
      };
      await write("apps/shop/.controllers/crash-loop.run", "1761651000 ok 1761650000\nmore\n");
      await write("apps/shop/.controllers/autoscale.run", `1761651000 ${SECRETS.inBody} 1\n`);
      await write("apps/shop/.controllers/pool.run", "1761651000 held 1761650000");
      await write("apps/blog/x", "");
      await write(
        "apps/shop/.controllers/actions.log",
        `${JSON.stringify({
          time: "2025-10-28T11:30:00Z",
          controller: "pool",
          recipeHash: "a".repeat(64),
          action: "refused-state",
          reason: SECRETS.inBody,
          holder: "h",
          alertOwner: true,
        })}\n`,
      );
      const root = spawnSync("sh", ["-c", 'cd "$1" && pwd', "sh", dir], {
        encoding: "utf8",
      }).stdout.trim();
      const answer = (command: string) =>
        spawnSync("sh", ["-c", command.replaceAll("/srv/apps", `${root}/apps`)], {
          encoding: "utf8",
        });
      const result = answer(STANDBY_CHECK_COMMAND);
      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout).toContain(
        "scheduled shop controller 2025-10-28T11:30:00Z pool refused-state\n",
      );
      // An app without a controller keeps the command it had.
      expect(answer(CHECK_COMMAND).stdout).toContain("scheduled shop controller\n");
      const said = result.stdout.split("\n").filter((line) => / runs? /.test(line));
      // The server's clock, then for how long it has run (not on every computer of ours).
      expect(said.map((line) => line.replace(/ runs \d+( \d+)?$/, " runs <now>"))).toEqual([
        "scheduled blog runs <now>",
        "scheduled shop runs <now>",
        "scheduled shop run crash-loop 1761651000 ok 1761650000",
        "scheduled shop run pool 1761651000 held 1761650000",
      ]);
      expect(result.stdout).not.toContain(SECRETS.inBody);
      expect(CHECK_COMMAND).not.toContain(".run");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

/** The lines STANDBY_CHECK_COMMAND adds about example-app's database `db`. */
function standbyLines(...said: string[]): string {
  return said.map((line) => `scheduled example-app standby db ${line}\n`).join("");
}

describe("a PostgreSQL standby (feature 100)", () => {
  const STANDBY = {
    app: "example-app",
    server: "hetzner-example-app",
    service: "db",
    standby: "standby",
    slot: "opscrew_standby",
  };
  const ON: CheckEnvironment = { ...PROD, standbys: [STANDBY] };
  const WELL = standbyLines("connected standby", "slot opscrew_standby reserved", "read");

  function world(...answers: string[]): World {
    const w = new World();
    w.config = config({ environments: [ON] });
    let at = 0;
    const get = w.disks.get.bind(w.disks);
    w.disks.get = (host) =>
      host === SERVER_HOST && answers.length > 0
        ? `${df(40)}${answers[Math.min(at++, answers.length - 1)]}`
        : get(host);
    return w;
  }

  it("passes a connected one, read once with the disk", async () => {
    const w = world(WELL);
    expect(await run(env(), w.io())).toBe(0);
    expect(w.open()).toEqual([]);
    expect(w.sshCalls).toHaveLength(1);
    expect(w.logs).toContain("hetzner-example-app: the standby of PostgreSQL db is connected.");
  });

  it("alerts on one that stays disconnected over every try, and closes the issue once it is back", async () => {
    const w = world(standbyLines("slot opscrew_standby reserved", "read"));
    await run(env(), w.io());
    expect(w.sshCalls).toHaveLength(3);
    const [issue] = w.open();
    expect(issue?.title).toBe(
      `OpsCrew check: example-app (prod) standby (server standby) of PostgreSQL db ${STANDBY_ALERTS.stopped.title}`,
    );
    expect(issue?.body).toContain("<!-- opscrew-check:example-app/prod/standby/db -->");
    expect(issue?.body).toContain(`${STANDBY_ALERTS.stopped.what}.`);
    expect(issue?.body).toContain("npx opscrew status");
    // Another standby's or slot's lines are not this one's.
    w.disks.get = () =>
      `${df(40)}${standbyLines("connected other", "slot opscrew_other lost", "slot opscrew_standby reserved", "read")}`;
    await run(env(), w.io());
    expect(w.open().map((open) => open.title)).toEqual([issue?.title]);
    w.disks.get = () => `${df(40)}${WELL}`;
    await run(env(), w.io());
    expect(w.open()).toEqual([]);
  });

  it("says nothing of one that is back at the next try", async () => {
    const w = world(standbyLines("slot opscrew_standby reserved", "read"), WELL);
    await run(env(), w.io());
    expect(w.sshCalls).toHaveLength(2);
    expect(w.open()).toEqual([]);
  });

  it.each(["unreserved", "lost"] as const)("alerts at once on a slot at %s", async (status) => {
    const w = world(standbyLines(`slot opscrew_standby ${status}`, "read"));
    await run(env(), w.io());
    expect(w.sshCalls).toHaveLength(1);
    expect(w.open()[0]?.title).toContain(STANDBY_ALERTS[status].title);
    expect(w.open()[0]?.body).toContain(`${STANDBY_ALERTS[status].what}.`);
  });

  it("takes a slot that is gone in every try as lost, and one not in use yet as neither", async () => {
    for (const lines of [["read"], ["connected standby", "read"]]) {
      const gone = world(standbyLines(...lines));
      await run(env(), gone.io());
      expect(gone.sshCalls).toHaveLength(3);
      expect(gone.open()[0]?.title).toContain(STANDBY_ALERTS.lost.title);
      // `db replica rebuild` makes it again within a moment.
      const made = world(standbyLines(...lines), WELL);
      await run(env(), made.io());
      expect(made.sshCalls).toHaveLength(2);
      expect(made.open()).toEqual([]);
    }
    const w = world(standbyLines("connected standby", "slot opscrew_standby ", "read"));
    await run(env(), w.io());
    expect(w.open()).toEqual([]);
  });

  it("knows nothing without its lines (an older key, or a database that didn't answer): no issue opens or closes", async () => {
    for (const answer of ["", standbyLines("slot opscrew_standby lost")]) {
      const w = world(answer);
      await run(env(), w.io());
      expect(w.open()).toEqual([]);
      expect(w.logs.join("\n")).toContain(
        "::warning::The server hetzner-example-app said nothing about the standby of PostgreSQL db, so it is not known how it does.",
      );
    }
    const w = world(standbyLines("slot opscrew_standby lost", "read"));
    await run(env(), w.io());
    expect(w.open()).toHaveLength(1);
    w.disks.get = () => df(40);
    await run(env(), w.io());
    expect(w.open()).toHaveLength(1);
  });

  it("doesn't check it while the app is stopped on purpose or its data is locked", async () => {
    for (const line of [
      "scheduled example-app stopped 2026-10-28T10:15:00Z\n",
      "scheduled example-app crypt locked\n",
    ]) {
      const w = world(`${line}${standbyLines("read")}`);
      await run(env(), w.io());
      expect(w.open().filter((issue) => issue.title.includes("standby"))).toEqual([]);
    }
  });

  it("asks the server's own runner for the standby too, in that runner's job only", async () => {
    const w = new World();
    const server: CheckEnvironment["server"] = { id: "own-example-app", via: "own-runner" };
    w.config = config({
      environments: [{ ...PROD, server, standbys: [{ ...STANDBY, server: "own-example-app" }] }],
    });
    w.localDisk = `${df(40)}${standbyLines("slot opscrew_standby lost", "read")}`;
    await run(env(), w.io());
    expect(w.open()).toEqual([]);
    await run(env(), w.io(["--only", "disk:own-example-app"]));
    expect(w.open()[0]?.title).toContain("must be copied again");
    expect(w.localStandby).toEqual([true]);
    w.config = config({ environments: [{ ...PROD, server }] });
    await run(env(), w.io(["--only", "disk:own-example-app"]));
    expect(w.localStandby).toEqual([true, false]);
  });

  it("says that the servers autoscaling creates are not read", async () => {
    const w = new World();
    w.config = config({ environments: [{ ...PROD, onDemand: true }] });
    await run(env(), w.io());
    expect(w.logs).toContain(
      "example-app (prod): the disks of the servers autoscaling creates are not checked: autoscaling deletes each one and makes a new one instead.",
    );
    expect(w.open()).toEqual([]);
  });

  it.skipIf(!inShell("timeout"))(
    "is read by the server's shell with fixed SELECTs, printing only names and states",
    async () => {
      const dir = await mkdtemp(join(tmpdir(), "opscrew-check-standby-"));
      try {
        const write = async (path: string, text: string) => {
          await mkdir(join(dir, path, ".."), { recursive: true });
          await writeFile(join(dir, path), text);
        };
        await write("apps/shop/services/db/pg_hba.conf", "# replication\n");
        await write("apps/shop/services/cache/other.conf", "x\n");
        await write("apps/blog/services/db/pg_hba.conf", "# a standby itself\n");
        await write("apps/plain/.env", "x\n");
        await write("apps/shop/services/-dash/pg_hba.conf", "# no service name\n");
        // A stand-in for docker: each app's primary, and what psql prints for the three queries.
        await write(
          "bin/docker",
          [
            "#!/bin/sh",
            'printf "%s\\n" "$*" >> "$(dirname "$0")/calls"',
            'case "$3" in',
            `shop) printf '1|standby|streaming\\n1|Odd name;|streaming\\n2|opscrew_standby|reserved\\n2|x|${SECRETS.inBody}\\n3|f|0\\n';;`,
            "blog) printf '3|t|0\\n';;",
            "esac",
            "",
          ].join("\n"),
        );
        spawnSync("chmod", ["+x", join(dir, "bin/docker")]);
        const root = spawnSync("sh", ["-c", 'cd "$1" && pwd', "sh", dir], {
          encoding: "utf8",
        }).stdout.trim();
        expect(STANDBY_CHECK_COMMAND).not.toContain('"');
        const command = `PATH=${root}/bin:$PATH; ${STANDBY_CHECK_COMMAND.replaceAll("/srv/apps", `${root}/apps`)}`;
        const result = spawnSync("sh", ["-c", command], { encoding: "utf8" });
        expect(result.status, result.stderr).toBe(0);
        expect(result.stdout.split("\n").filter((line) => line.includes(" standby "))).toEqual([
          "scheduled shop standby db connected standby",
          "scheduled shop standby db slot opscrew_standby reserved",
          "scheduled shop standby db read",
        ]);
        expect(result.stdout).not.toContain(SECRETS.inBody);
        const calls = (await readFile(join(dir, "bin/calls"), "utf8")).trim().split("\n");
        expect(calls).toHaveLength(2);
        for (const call of calls) {
          expect(call).toContain("default_transaction_read_only=on");
          expect(call).not.toMatch(/INSERT|UPDATE|DELETE|ALTER|DROP|CREATE/);
          expect(call).not.toContain("-dash");
        }
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    },
  );

  it.skipIf(!inShell("timeout"))(
    "keeps the disk's result when every database hangs: one limit over all of them, below the check's 60 seconds",
    async () => {
      const dir = await mkdtemp(join(tmpdir(), "opscrew-check-hang-"));
      try {
        for (const db of ["a", "b", "c", "d"]) {
          await mkdir(join(dir, "apps/shop/services", db), { recursive: true });
          await writeFile(join(dir, "apps/shop/services", db, "pg_hba.conf"), "x\n");
        }
        await mkdir(join(dir, "bin"));
        const program = (name: string, ...lines: string[]) =>
          writeFile(join(dir, "bin", name), ["#!/bin/sh", ...lines, ""].join("\n"), {
            mode: 0o755,
          });
        // Each hang takes its whole limit, on a clock that only those move.
        await writeFile(join(dir, "clock"), "1000");
        await program("docker", "exit 0");
        await program("date", 'cat "$(dirname "$0")/../clock"');
        await program(
          "timeout",
          'while [ "$1" = -s ]; do shift 2; done',
          'c="$(dirname "$0")/../clock"; n=$(cat "$c"); echo $((n + $1)) > "$c"',
          "exit 124",
        );
        const root = spawnSync("sh", ["-c", 'cd "$1" && pwd', "sh", dir], {
          encoding: "utf8",
        }).stdout.trim();
        const command = `PATH=${root}/bin:$PATH; ${STANDBY_CHECK_COMMAND.replaceAll("/srv/apps", `${root}/apps`)}`;
        const result = spawnSync("sh", ["-c", command], { encoding: "utf8" });
        expect(result.status, result.stderr).toBe(0);
        // What the disk check reads comes first.
        expect(result.stdout.split("\n")[0]).toContain("Filesystem");
        expect(result.stdout).not.toContain(" standby ");
        // The login over SSH may take 20 of the 60 seconds.
        const spent = Number((await readFile(join(dir, "clock"), "utf8")).trim()) - 1000;
        expect(spent).toBeGreaterThan(0);
        expect(spent).toBeLessThanOrEqual(30);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    },
  );
});

/** True when `program` runs in sh here. */
function inShell(program: string): boolean {
  return spawnSync("sh", ["-c", `command -v ${program}`]).status === 0;
}

describe.skipIf(!inShell("stat") || !inShell("tail"))("CHECK_COMMAND in a real shell", () => {
  let dir: string | undefined;
  afterEach(async () => {
    if (dir !== undefined) await rm(dir, { recursive: true, force: true });
  });

  it("prints df, then each app's log time, last id, the number of lines after it and whether a snapshot is being taken, never the log's text, and the check reads them", async () => {
    expect(CHECK_COMMAND).not.toContain('"');
    // The id line `snapshot.sh` prints once the snapshot is taken.
    const ID_LINE = "20261028T030000Z";
    const secret = SECRETS.inBody;
    dir = await mkdtemp(join(tmpdir(), "opscrew-check-command-"));
    const write = async (path: string, text: string) => {
      await mkdir(join(dir as string, path, ".."), { recursive: true });
      await writeFile(join(dir as string, path), text);
    };
    const logs: Record<string, string[]> = {
      // Taken: an older run's id further up, and lines with shell characters before the last id.
      "example-app": [
        "20261021T030000Z",
        ...Array.from({ length: 60 }, (_, n) => `line ${n} * $HOME`),
        ID_LINE,
        "",
      ],
      // Taken, but its copy off the server failed.
      shop: ["web was left out", ID_LINE, `upload failed: ${secret}`, "  ", "exit 1"],
      // Not taken, and one being taken now.
      blog: ["web was left out", `failed: ${secret}`],
    };
    for (const [app, lines] of Object.entries(logs)) {
      await write(`apps/${app}/.snapshots/scheduled.log`, `${lines.join("\n")}\n`);
    }
    // Restore drills: shop's last scheduled one that ran failed, then one was skipped and one
    // ran by hand; example-app's have only been skipped; blog has none.
    await write(
      "apps/shop/.snapshots/drills.log",
      [
        "2026-10-21T03:20:00Z scheduled healthy id=20261021T000000Z version=aaaaaaaaaaaa start=2026-10-21T03:05:00Z parts=db:7:1 health=healthy:9 tables=db:3 removal=removed cleaned=no reason=-",
        `2026-10-28T03:20:00Z scheduled not-restored id=20261028T000000Z version=- start=2026-10-28T03:05:00Z parts=- health=- tables=- removal=removed cleaned=no reason=${secret}`,
        "2026-10-28T09:00:00Z scheduled skipped id=- version=- start=2026-10-28T09:00:00Z parts=- health=- tables=- removal=- cleaned=no reason=locked",
        "2026-10-28T10:00:00Z manual healthy id=20261028T000000Z version=- start=2026-10-28T09:55:00Z parts=- health=- tables=- removal=removed cleaned=no reason=-",
        "",
      ].join("\n"),
    );
    await write(
      "apps/example-app/.snapshots/drills.log",
      "2026-10-28T03:05:00Z scheduled skipped id=- version=- start=2026-10-28T03:05:00Z parts=- health=- tables=- removal=- cleaned=no reason=memory\n",
    );
    await mkdir(join(dir, "apps/blog/.snapshots/20261028T030000Z.partial"), { recursive: true });
    // Drill schedules: shop's since a week, after its oldest scheduled snapshot (two weeks old),
    // and a release snapshot that is no scheduled one; example-app's with no scheduled snapshot.
    const seconds = (iso: string) => new Date(iso).getTime() / 1000;
    await write("apps/shop/.drill-recipe/schedule", "weekly\n");
    await utimes(
      join(dir, "apps/shop/.drill-recipe/schedule"),
      seconds("2026-10-21T10:00:00Z"),
      seconds("2026-10-21T10:00:00Z"),
    );
    for (const [id, at] of [
      ["20261014T030000Z", "2026-10-14T03:05:00Z"],
      ["20261021T030000Z", "2026-10-21T03:05:00Z"],
      ["0123456789abcdef", "2026-10-01T00:00:00Z"],
    ] as const) {
      await mkdir(join(dir, "apps/shop/.snapshots", id), { recursive: true });
      await utimes(join(dir, "apps/shop/.snapshots", id), seconds(at), seconds(at));
    }
    await write("apps/example-app/.drill-recipe/schedule", "weekly\n");
    await write("apps/Odd name/.snapshots/scheduled.log", "failed\n");
    await mkdir(join(dir, "apps/no-log"), { recursive: true });
    // Controller alerts: shop has an open crash-loop rollback alert followed by autoscale scale-out
    // (must keep crash-loop alert open and never leak secret reason); no-log has NO scheduled.log
    // yet still gets its .controllers/actions.log read; example-app has a resolved alert.
    await write(
      "apps/shop/.controllers/actions.log",
      [
        JSON.stringify({
          time: "2026-10-28T10:00:00.500Z",
          controller: "crash-loop",
          recipeHash: "a".repeat(64),
          action: "rollback-once",
          reason: `secret ${secret}`,
          holder: "h1",
          alertOwner: true,
        }),
        JSON.stringify({
          time: "2026-10-28T10:05:00Z",
          controller: "autoscale",
          recipeHash: "b".repeat(64),
          action: "scale-out",
          reason: "high cpu",
          holder: "h2",
        }),
        "",
      ].join("\n"),
    );
    await write(
      "apps/no-log/.controllers/actions.log",
      `${JSON.stringify({
        time: "2026-10-28T11:00:00Z",
        controller: "crash-loop",
        recipeHash: "c".repeat(64),
        action: "stop-schema-unknown",
        reason: `unknown schema ${secret}`,
        holder: "h3",
        alertOwner: true,
      })}\n`,
    );
    await write(
      "apps/example-app/.controllers/actions.log",
      [
        JSON.stringify({
          time: "2026-10-28T09:00:00Z",
          controller: "crash-loop",
          recipeHash: "a".repeat(64),
          action: "rollback-once",
          reason: "rolled back",
          holder: "h4",
          alertOwner: true,
        }),
        JSON.stringify({
          time: "2026-10-28T09:30:00Z",
          controller: "crash-loop",
          recipeHash: "a".repeat(64),
          action: "resumed",
          reason: "resumed",
          holder: "h5",
          alertOwner: false,
        }),
        "",
      ].join("\n"),
    );
    // A stand-in for flock: the start lock is held.
    await write("bin/flock", "#!/bin/sh\nexit 1\n");
    spawnSync("chmod", ["+x", join(dir, "bin/flock")]);
    // The folder as the shell names it.
    const root = spawnSync("sh", ["-c", 'cd "$1" && pwd', "sh", dir], {
      encoding: "utf8",
    }).stdout.trim();
    const command = `PATH=${root}/bin:$PATH; ${CHECK_COMMAND.replaceAll("/srv/apps", `${root}/apps`)}`;
    const result = spawnSync("sh", ["-c", command], { encoding: "utf8" });
    expect(result.status, result.stderr).toBe(0);
    const out = result.stdout.split("\n");
    expect(out[0]).toMatch(/^Filesystem/);
    expect(out).toContain("scheduled");
    // Only folders with OpsCrew's app names are read, and nothing a log says is printed.
    for (const text of ["Odd", "line ", "left out", "failed", "exit", secret]) {
      expect(result.stdout).not.toContain(text);
    }
    // Each app's lines are what scheduledLog reads of its log, then the last scheduled drill that ran.
    for (const [app, lines] of Object.entries(logs)) {
      const printed = out.filter(
        (line) =>
          line.startsWith(`scheduled ${app} `) &&
          !line.startsWith(`scheduled ${app} since `) &&
          !line.startsWith(`scheduled ${app} controller`) &&
          !line.startsWith(`scheduled ${app} stopped`),
      );
      expect(printed[0]).toMatch(new RegExp(`^scheduled ${app} at \\d+$`));
      const expected = scheduled(app, new Date(0), lines, app === "blog").split("\n");
      expect(printed.slice(1, -1)).toEqual(expected.slice(1, -1));
    }
    expect(out).toContain("scheduled shop after 2");
    expect(out).toContain("scheduled shop drill 2026-10-28T03:20:00Z not-restored");
    expect(out).toContain("scheduled example-app drill");
    expect(out).toContain("scheduled blog drill");
    expect(out).toContain(
      "scheduled shop controller 2026-10-28T10:00:00Z crash-loop rollback-once",
    );
    expect(out).toContain(
      "scheduled no-log controller 2026-10-28T11:00:00Z crash-loop stop-schema-unknown",
    );
    expect(out).toContain("scheduled example-app controller");
    expect(out).toContain("scheduled blog controller");
    // The later of shop's schedule and its oldest scheduled snapshot; none without either.
    expect(out).toContain(`scheduled shop since ${seconds("2026-10-21T10:00:00Z")}`);
    expect(out.filter((line) => line.includes(" since "))).toHaveLength(1);
    await utimes(
      join(dir, "apps/shop/.drill-recipe/schedule"),
      seconds("2026-10-01T10:00:00Z"),
      seconds("2026-10-01T10:00:00Z"),
    );
    const again = spawnSync("sh", ["-c", command], { encoding: "utf8" });
    expect(again.stdout.split("\n")).toContain(
      `scheduled shop since ${seconds("2026-10-14T03:05:00Z")}`,
    );
    expect(result.stdout).not.toContain("locked");

    // The check reads that answer: the disk, a success, a failed copy and a snapshot being taken.
    const world = new World();
    const on = (key: string, app: string, hostname: string): CheckEnvironment => ({
      key,
      hosts: [{ hostname, healthPath: "/" }],
      snapshots: { app, servers: ["hetzner-example-app"] },
    });
    world.config = config({
      environments: [
        { ...PROD, snapshots: { app: "example-app", servers: ["hetzner-example-app"] } },
        on("shop/prod", "shop", "shop.example.com"),
        on("blog/prod", "blog", "blog.example.com"),
      ],
    });
    world.disks.set(SERVER_HOST, result.stdout);
    await run(env(), world.io());
    const summary = world.summaries.at(-1) ?? "";
    expect(summary).toContain("- example-app/prod/disk/hetzner-example-app: passed");
    expect(summary).toContain("- example-app/prod/snapshot/hetzner-example-app: passed");
    expect(summary).toContain(
      `- shop/prod/snapshot/hetzner-example-app: failed: The scheduled snapshot ${ID_LINE} of shop`,
    );
    expect(summary).toContain(
      "- blog/prod/snapshot/hetzner-example-app: not checked (see the log)",
    );
  });

  it("keeps alerting when rollback-once is followed by disarmed or already-rolled-back without alertOwner (including under POSIX awk)", async () => {
    dir = await mkdtemp(join(tmpdir(), "opscrew-check-ctrl-awk-"));
    const write = async (path: string, text: string) => {
      await mkdir(join(dir as string, path, ".."), { recursive: true });
      await writeFile(join(dir as string, path), text);
    };
    await write(
      "apps/disarmed-app/.controllers/actions.log",
      [
        JSON.stringify({
          time: "2026-10-28T10:00:00Z",
          controller: "crash-loop",
          recipeHash: "a".repeat(64),
          action: "rollback-once",
          reason: "Rolled back",
          holder: "h1",
          alertOwner: true,
        }),
        // No alertOwner field: must still stay alerting, never resolve!
        JSON.stringify({
          time: "2026-10-28T10:15:00Z",
          controller: "crash-loop",
          recipeHash: "a".repeat(64),
          action: "disarmed",
          reason: "Disarmed after rollback",
          holder: "h2",
        }),
        "",
      ].join("\n"),
    );
    await write(
      "apps/already-app/.controllers/actions.log",
      [
        JSON.stringify({
          time: "2026-10-28T10:00:00Z",
          controller: "crash-loop",
          recipeHash: "a".repeat(64),
          action: "rollback-once",
          reason: "Rolled back",
          holder: "h1",
          alertOwner: true,
        }),
        // No alertOwner field: must still stay alerting, never resolve!
        JSON.stringify({
          time: "2026-10-28T10:20:00Z",
          controller: "crash-loop",
          recipeHash: "a".repeat(64),
          action: "already-rolled-back",
          reason: "Release already rolled back once",
          holder: "h3",
        }),
        "",
      ].join("\n"),
    );

    const root = spawnSync("sh", ["-c", 'cd "$1" && pwd', "sh", dir], {
      encoding: "utf8",
    }).stdout.trim();
    const command = CHECK_COMMAND.replaceAll("/srv/apps", `${root}/apps`);
    const result = spawnSync("sh", ["-c", command], { encoding: "utf8" });
    expect(result.status, result.stderr).toBe(0);
    const out = result.stdout.split("\n");
    expect(out).toContain(
      "scheduled disarmed-app controller 2026-10-28T10:15:00Z crash-loop disarmed",
    );
    expect(out).toContain(
      "scheduled already-app controller 2026-10-28T10:20:00Z crash-loop already-rolled-back",
    );

    // If the host awk supports --posix (e.g. gawk), verify the script passes strict POSIX mode too.
    if (spawnSync("awk", ["--posix", "BEGIN { exit 0 }"]).status === 0) {
      const posixCmd = command.replace("awk -v", "awk --posix -v");
      const posixResult = spawnSync("sh", ["-c", posixCmd], { encoding: "utf8" });
      expect(posixResult.status, posixResult.stderr).toBe(0);
      const posixOut = posixResult.stdout.split("\n");
      expect(posixOut).toContain(
        "scheduled disarmed-app controller 2026-10-28T10:15:00Z crash-loop disarmed",
      );
      expect(posixOut).toContain(
        "scheduled already-app controller 2026-10-28T10:20:00Z crash-loop already-rolled-back",
      );
    }
  });
});

describe("old credentials", () => {
  const RECORD = "opscrew/credentials.yaml";
  const daysBefore = (days: number) => new Date(START.getTime() - days * 86_400_000).toISOString();
  type Entries = CredentialsRecord["environments"][string];

  /**
   * The world with PROD's credentials `names` (by default those `prod` has) checked at
   * `maxAgeDays`, its record holding `prod` (none with `prod` undefined).
   */
  function credentialsWorld(
    prod: Entries | undefined,
    o: { maxAgeDays?: number; since?: string; names?: string[]; flags?: string } = {},
  ) {
    const world = new World();
    const { maxAgeDays = 365, names = Object.keys(prod ?? {}), flags = "", since } = o;
    world.config = config({
      environments: [
        {
          ...PROD,
          credentials: {
            record: RECORD,
            environment: "prod",
            maxAgeDays,
            ...(since === undefined ? {} : { since }),
            names,
            flags,
          },
        },
      ],
    });
    if (prod !== undefined) world.files.set(RECORD, record(prod));
    return world;
  }

  /** The record as OpsCrew writes it, with `prod` and an old credential of `staging`. */
  function record(prod: Entries): string {
    return serializeArtifact("credentials", {
      schemaVersion: 1,
      environments: {
        prod,
        staging: { db: { madeAt: daysBefore(900), generation: 1 } },
      },
    });
  }

  const titles = (world: World) => world.open().map((issue) => issue.title);

  it("opens an issue for each credential of the environment older than the age, and closes it once rotated", async () => {
    const world = credentialsWorld({
      db: { madeAt: daysBefore(400), generation: 1 },
      // Exactly the age: not older.
      cache: { madeAt: daysBefore(500), rotatedAt: daysBefore(365), generation: 2 },
      "app:SECRET_KEY_BASE": { rotatedAt: daysBefore(366), generation: 3 },
      "deploy-key": { madeAt: daysBefore(100), generation: 1 },
    });
    expect(await run(env(), world.io())).toBe(0);
    expect(titles(world)).toEqual([
      "OpsCrew check: example-app (prod) credential db is older than 365 days",
      "OpsCrew check: example-app (prod) credential app:SECRET_KEY_BASE is older than 365 days",
    ]);
    const [db] = world.open();
    expect(db?.body).toContain("<!-- opscrew-check:example-app/prod/credential/db -->");
    expect(db?.body).toContain(
      "The credential db of example-app (prod) was made on 2025-09-23, 400 days ago: more than 365 days.",
    );
    expect(db?.body).toContain("To rotate it, run `npx opscrew rotate db` in this repository.");
    expect(world.open()[1]?.body).toContain(
      "The credential app:SECRET_KEY_BASE of example-app (prod) was last rotated on 2025-10-27, 366 days ago: more than 365 days.",
    );

    // db rotated: its issue closes; the other stays.
    world.files.set(
      RECORD,
      record({
        db: { madeAt: daysBefore(400), rotatedAt: START.toISOString(), generation: 2 },
        "app:SECRET_KEY_BASE": { rotatedAt: daysBefore(366), generation: 3 },
      }),
    );
    world.later(60);
    expect(await run(env(), world.io())).toBe(0);
    expect(db?.state_reason).toBe("completed");
    expect(titles(world)).toEqual([
      "OpsCrew check: example-app (prod) credential app:SECRET_KEY_BASE is older than 365 days",
    ]);
  });

  it("uses the age check.json gives", async () => {
    const world = credentialsWorld(
      { "deploy-key": { madeAt: daysBefore(100), generation: 1 } },
      { maxAgeDays: 90 },
    );
    expect(await run(env(), world.io())).toBe(0);
    expect(titles(world)).toEqual([
      "OpsCrew check: example-app (prod) credential deploy-key is older than 90 days",
    ]);
  });

  it("dates a credential the record lacks from the first deploy, as advise does, even without a record yet", async () => {
    const names = ["db", "deploy-key"];
    const fresh = credentialsWorld(undefined, { since: daysBefore(400), names });
    expect(await run(env(), fresh.io())).toBe(0);
    expect(titles(fresh)).toEqual([
      "OpsCrew check: example-app (prod) credential db is older than 365 days",
      "OpsCrew check: example-app (prod) credential deploy-key is older than 365 days",
    ]);
    expect(fresh.open()[0]?.body).toContain(
      "The credential db of example-app (prod) dates from the first deploy, on 2025-09-23, 400 days ago: more than 365 days.",
    );

    // The record's date wins over the first deploy.
    const rotated = credentialsWorld(
      { db: { rotatedAt: daysBefore(10), generation: 2 } },
      { since: daysBefore(400), names },
    );
    expect(await run(env(), rotated.io())).toBe(0);
    expect(titles(rotated)).toEqual([
      "OpsCrew check: example-app (prod) credential deploy-key is older than 365 days",
    ]);

    // Before the first deploy, a credential without a record entry has no date.
    const undeployed = credentialsWorld(undefined, { names });
    expect(await run(env(), undeployed.io())).toBe(0);
    expect(undeployed.open()).toEqual([]);
  });

  it("checks only the names check.json gives, never a user's token the record has", async () => {
    const world = credentialsWorld(
      {
        db: { madeAt: daysBefore(400), generation: 1 },
        hetzner: { rotatedAt: daysBefore(800), generation: 2 },
      },
      { names: ["db"] },
    );
    expect(await run(env(), world.io())).toBe(0);
    expect(titles(world)).toEqual([
      "OpsCrew check: example-app (prod) credential db is older than 365 days",
    ]);
  });

  it("gives the exact command for the app and environment", async () => {
    const world = credentialsWorld(
      { db: { madeAt: daysBefore(400), generation: 1 } },
      { flags: " --app admin --env staging" },
    );
    expect(await run(env(), world.io())).toBe(0);
    expect(world.open()[0]?.body).toContain(
      "To rotate it, run `npx opscrew rotate db --app admin --env staging` in this repository.",
    );
  });

  it("reads no record when check.json has no credentials for the environment", async () => {
    const world = new World();
    world.files.set(RECORD, record({ db: { madeAt: daysBefore(900), generation: 1 } }));
    const io = world.io();
    const repoFile = vi.fn(io.repoFile);
    expect(await run(env(), { ...io, repoFile })).toBe(0);
    expect(repoFile).not.toHaveBeenCalled();
    expect(world.open()).toEqual([]);
  });

  it("keeps its issues open while the record can't be read", async () => {
    const world = credentialsWorld({ db: { madeAt: daysBefore(400), generation: 1 } });
    expect(await run(env(), world.io())).toBe(0);
    expect(world.open()).toHaveLength(1);

    world.files.set(RECORD, "environments:\n  prod: [not, the, form]\n");
    expect(await run(env(), world.io())).toBe(0);
    expect(world.open()).toHaveLength(1);
    expect(world.logs).toContain(
      "::warning::opscrew/credentials.yaml is not in the form OpsCrew writes, so the credentials of example-app (prod) were not checked. Restore it from the repository's history.",
    );
  });
});

describe("stopped apps (T7911)", () => {
  it("reports stopped on purpose, skips the health probe and opens no issue when the server reports .stopped", async () => {
    const world = new World();
    world.answer("example.com", 502);
    world.disks.set(SERVER_HOST, `${df(40)}scheduled example-app stopped 2026-10-28T10:15:00Z\n`);

    expect(await run(env(), world.io())).toBe(0);
    expect(world.hostRequests).toEqual([]);
    expect(world.open()).toEqual([]);
    expect(world.logs).toContain(
      "example.com: example-app (prod) is stopped on purpose (since 2026-10-28 10:15 UTC); skipping health probe.",
    );
  });

  it("skips the health probe for a second environment sharing a server via appServerId (L1)", async () => {
    const world = new World();
    world.config = config({
      environments: [
        {
          key: "example-app/prod",
          app: "example-app",
          hosts: [{ hostname: "example.com", healthPath: "/health" }],
          server: { id: "own-1", secret: "OPSCREW_CHECK_SERVER", via: "github" },
        },
        {
          key: "example-app/staging",
          app: "example-app-staging",
          hosts: [{ hostname: "staging.example.com", healthPath: "/health" }],
          appServerId: "own-1",
        },
      ],
    });
    world.answer("example.com", 200);
    world.answer("staging.example.com", 502);
    world.disks.set(
      SERVER_HOST,
      `${df(40)}scheduled example-app-staging stopped 2026-10-28T10:15:00Z\n`,
    );

    expect(await run(env(), world.io())).toBe(0);
    expect(world.hostRequests).toEqual(["https://example.com/health"]);
    expect(world.open()).toEqual([]);
    expect(world.logs).toContain(
      "staging.example.com: example-app (staging) is stopped on purpose (since 2026-10-28 10:15 UTC); skipping health probe.",
    );
  });

  it("does not read io.local() from the main GitHub job for an own-runner server (L1)", async () => {
    const world = new World();
    world.config = config({
      environments: [
        {
          key: "example-app/prod",
          hosts: [{ hostname: "example.com", healthPath: "/health" }],
          server: { id: "own-example-app", via: "own-runner" },
        },
      ],
    });
    world.answer("example.com", 502);
    world.localDisk = `${df(40)}scheduled example-app stopped 2026-10-28T10:15:00Z\n`;

    expect(await run(env(), world.io())).toBe(0);
    expect(world.hostRequests).toEqual([
      "https://example.com/health",
      "https://example.com/health",
      "https://example.com/health",
    ]);
    expect(world.open()).toHaveLength(1);
  });

  it("passes the scheduled snapshot check without alerting when the server reports scheduled skipped", async () => {
    const world = new World();
    world.config = config({
      environments: [
        {
          ...PROD,
          snapshots: { app: "example-app", servers: ["hetzner-example-app"] },
        },
      ],
    });
    world.disks.set(
      SERVER_HOST,
      `${df(40)}scheduled example-app skipped\nscheduled example-app stopped 2026-10-28T10:15:00Z\n`,
    );

    expect(await run(env(), world.io())).toBe(0);
    expect(world.open()).toEqual([]);
    expect(world.logs).toContain(
      "hetzner-example-app: the last scheduled snapshot of example-app was skipped because the app is stopped.",
    );
    expect(world.summaries.at(-1)).toContain(
      "- example-app/prod/snapshot/hetzner-example-app: passed",
    );
  });

  it("treats skipped: the app is stopped as not failed in shared scheduledLog/scheduledFailed", () => {
    const skipped = scheduledLog(["skipped: the app is stopped"]);
    expect(skipped.skipped).toBe(true);
    expect(scheduledFailed({ ...skipped, after: skipped.after.length })).toBe(false);

    const mixed = scheduledLog(["skipped: the app is stopped", "error: something broke"]);
    expect(mixed.skipped).toBeUndefined();
    expect(scheduledFailed({ ...mixed, after: mixed.after.length })).toBe(true);

    // N3: matches CHECK_COMMAND's strict single-non-blank-line rule.
    const dup = scheduledLog(["skipped: the app is stopped", "skipped: the app is stopped"]);
    expect(dup.skipped).toBeUndefined();
    expect(scheduledFailed({ ...dup, after: dup.after.length })).toBe(true);
  });

  it("uses environment.app when a further app's folder name differs from its key", async () => {
    const world = new World();
    world.config = config({
      environments: [
        {
          key: "docs/prod",
          app: "custom-docs-folder",
          hosts: [{ hostname: "docs.example.com", healthPath: "/health" }],
          server: {
            id: "hetzner-custom-docs-folder",
            secret: "OPSCREW_CHECK_SERVER",
            via: "github",
          },
        },
      ],
    });
    world.answer("docs.example.com", 502);
    world.disks.set(
      SERVER_HOST,
      `${df(40)}scheduled custom-docs-folder stopped 2026-10-28T10:15:00Z\n`,
    );

    expect(await run(env(), world.io())).toBe(0);
    expect(world.hostRequests).toEqual([]);
    expect(world.open()).toEqual([]);
    expect(world.logs).toContain(
      "docs.example.com: docs (prod) is stopped on purpose (since 2026-10-28 10:15 UTC); skipping health probe.",
    );
  });

  it("leaves the health probe unchanged when the server reports no stopped timestamp", async () => {
    const world = new World();
    world.answer("example.com", 502);
    world.disks.set(SERVER_HOST, `${df(40)}scheduled example-app stopped\n`);

    expect(await run(env(), world.io())).toBe(0);
    expect(world.hostRequests).toHaveLength(3);
    expect(world.open().map((issue) => issue.title)).toEqual([
      "OpsCrew check: example-app (prod) answers HTTP 502 on example.com",
    ]);
  });
});

describe("check.mjs as the main module", () => {
  it("reads check.json next to it and runs with the real side effects", async () => {
    const dir = await mkdtemp(join(tmpdir(), "opscrew-check-main-"));
    try {
      await writeFile(join(dir, "check.mjs"), readCheckScript());
      await writeFile(join(dir, "check.json"), JSON.stringify(config()));
      // Without GitHub's variables it stops before any request.
      const result = spawnSync(process.execPath, ["check.mjs"], {
        cwd: dir,
        encoding: "utf8",
        env: { PATH: process.env.PATH },
      });
      expect(result.status, result.stderr).toBe(1);
      expect(result.stdout).toContain(
        "::error::GITHUB_TOKEN and GITHUB_REPOSITORY must be set: run the check in GitHub Actions.",
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe.skipIf(process.platform === "win32")("sshRead", () => {
  let dir: string | undefined;
  afterEach(async () => {
    vi.unstubAllEnvs();
    if (dir !== undefined) await rm(dir, { recursive: true, force: true });
  });

  it("runs ssh with the key and known hosts in 0600 files under RUNNER_TEMP, removed afterwards", async () => {
    dir = await mkdtemp(join(tmpdir(), "opscrew-sshread-"));
    const bin = join(dir, "bin");
    const temp = join(dir, "runner-temp");
    const record = join(dir, "record");
    await mkdir(bin);
    await mkdir(temp);
    // A stand-in for ssh: it records its arguments and the key files' modes, then prints a df table.
    await writeFile(
      join(bin, "ssh"),
      [
        "#!/bin/sh",
        `printf '%s\\n' "$@" > '${record}'`,
        `stat -c '%a' "$2" >> '${record}'`,
        `for a in "$@"; do case "$a" in UserKnownHostsFile=*) stat -c '%a' "\${a#UserKnownHostsFile=}" >> '${record}'; cat "\${a#UserKnownHostsFile=}" >> '${record}';; esac; done`,
        `echo 'Filesystem 1-blocks Used Available Capacity Mounted on'`,
        `echo '/dev/sda1 100 40 60 40% /'`,
      ].join("\n"),
      { mode: 0o755 },
    );
    vi.stubEnv("PATH", `${bin}:${process.env.PATH}`);
    vi.stubEnv("RUNNER_TEMP", temp);

    expect(await sshRead(REACH, SECRETS.sshKey)).toContain("/dev/sda1 100 40 60 40% /");
    const lines = (await readFile(record, "utf8")).trim().split("\n");
    const keyFile = lines[1] ?? "";
    expect(keyFile.startsWith(join(temp, "opscrew-check-"))).toBe(true);
    expect(lines.slice(0, 15)).toEqual([
      "-i",
      keyFile,
      "-o",
      "StrictHostKeyChecking=yes",
      "-o",
      `UserKnownHostsFile=${join(keyFile, "..", "known_hosts")}`,
      "-o",
      "IdentitiesOnly=yes",
      "-o",
      "BatchMode=yes",
      "-o",
      "ConnectTimeout=20",
      "-p",
      "2222",
      `deploy@${SERVER_HOST}`,
    ]);
    expect(lines.slice(15)).toEqual(["df", "600", "600", REACH.knownHosts]);
    expect(await readdir(temp)).toEqual([]);
  });
});

describe("encrypted data check, unlock output and alerts (081, T8110)", () => {
  it("parses locked, boot uptime, and unlocked crypt lines from CHECK_COMMAND output", () => {
    expect(
      parseCryptState(
        "scheduled\nscheduled shop crypt locked\nscheduled shop crypt boot 7500\n",
        "shop",
      ),
    ).toEqual({ state: "locked", bootSeconds: 7500 });
    expect(parseCryptState("scheduled\nscheduled shop crypt locked\n", "shop")).toEqual({
      state: "locked",
    });
    expect(
      parseCryptState("scheduled\nscheduled shop crypt unlocked 1793188800\n", "shop"),
    ).toEqual({ state: "unlocked", sinceSeconds: 1793188800 });
    expect(parseCryptState("scheduled\n", "shop")).toBeUndefined();
  });

  it("writes locked output, marks snapshots locked without failing, opens issue after >2 intervals or --unlock-failed, and closes on unlocked", async () => {
    const world = new World();
    world.config = config({
      intervalMinutes: 15,
      environments: [
        {
          ...PROD,
          app: "example-app",
          snapshots: { app: "example-app", servers: ["hetzner-example-app"] },
          crypt: { app: "example-app", server: "hetzner-example-app" },
        },
      ],
    });
    world.answer("example.com", 503);
    const env = {
      GITHUB_TOKEN: SECRETS.token,
      GITHUB_REPOSITORY: REPOSITORY,
      OPSCREW_CHECK_SSH_KEY: SECRETS.sshKey,
      OPSCREW_CHECK_SERVER: JSON.stringify([APP_ENTRY]),
    };

    // 1. Locked for 5 minutes (<= 2 * 15 = 30m): outputs locked env, snapshots read locked, no issue yet.
    world.disks.set(
      SERVER_HOST,
      `${df(40)}\nscheduled\nscheduled example-app crypt locked\nscheduled example-app crypt boot 300\n`,
    );
    expect(await run(env, world.io())).toBe(0);
    expect(world.outputs.at(-1)).toBe("locked=,example-app/prod,\n");
    expect(world.open()).toHaveLength(0);
    expect(world.summaries.at(-1)).toContain(
      "- example-app/prod/snapshot/hetzner-example-app: locked",
    );

    // 2. Unlock job fails (--unlock-failed): opens one issue for example-app/prod/crypt/hetzner-example-app.
    expect(
      await run(
        { GITHUB_TOKEN: SECRETS.token, GITHUB_REPOSITORY: REPOSITORY },
        world.io(["--unlock-failed", "example-app/prod"]),
      ),
    ).toBe(0);
    expect(world.open()).toHaveLength(1);
    expect(world.open()[0]?.title).toContain("encrypted data unlock failed");

    // 3. Locked for >2 intervals (35 minutes = 2100s > 1800s): the issue says already that the unlock
    // failed, until a run in which that job didn't.
    world.disks.set(
      SERVER_HOST,
      `${df(40)}\nscheduled\nscheduled example-app crypt locked\nscheduled example-app crypt boot 2100\n`,
    );
    expect(await run(env, world.io())).toBe(0);
    expect(world.open()[0]?.title).toContain("encrypted data unlock failed");
    expect(await run(env, world.io())).toBe(0);
    expect(world.open()).toHaveLength(1);
    expect(world.open()[0]?.title).toContain("encrypted data stayed locked");

    // 4. Unlocked: closes the issue and emits empty locked output.
    world.answer("example.com", 200);
    world.disks.set(
      SERVER_HOST,
      `${df(40)}\nscheduled\nscheduled example-app crypt unlocked 1793189000\n`,
    );
    expect(await run(env, world.io())).toBe(0);
    expect(world.outputs.at(-1)).toBe("locked=\n");
    expect(world.open()).toHaveLength(0);
  });

  it("changes the issue only when what fails changes, over many runs", async () => {
    const world = new World();
    world.config = config({
      environments: [{ ...PROD, crypt: { app: "example-app", server: "hetzner-example-app" } }],
    });
    const state = (lines: string) => world.disks.set(SERVER_HOST, `${df(40)}${lines}\n`);
    const check = async (unlock: "fails" | "doesn't fail") => {
      expect(await run(env(), world.io())).toBe(0);
      if (unlock === "fails") {
        expect(await run(env(), world.io(["--unlock-failed", "example-app/prod"]))).toBe(0);
      }
      world.later(15);
      const [issue] = world.open();
      return [issue?.title.replace(/^.*encrypted data (.*) on .*$/, "$1"), world.edits];
    };
    state("scheduled example-app crypt locked\nscheduled example-app crypt boot 7200");
    // Opened as "stayed locked", then the job of the same run says more.
    expect(await check("fails")).toEqual(["unlock failed", 1]);
    const text = world.open()[0]?.body;
    for (let n = 0; n < 6; n++) expect(await check("fails")).toEqual(["unlock failed", 1]);
    expect(world.open()[0]?.comments).toHaveLength(1);
    expect(world.open()[0]?.body).toBe(text);

    // The job no longer fails, but the data stays locked: said by the run after that one.
    expect(await check("doesn't fail")).toEqual(["unlock failed", 1]);
    expect(await check("doesn't fail")).toEqual(["stayed locked", 2]);
    expect(await check("doesn't fail")).toEqual(["stayed locked", 2]);
    // It fails again: said once, and it takes a new run without a failure to change back.
    expect(await check("fails")).toEqual(["unlock failed", 3]);
    expect(await check("fails")).toEqual(["unlock failed", 3]);
    expect(world.open()[0]?.eyes).toEqual([]);

    state("scheduled example-app crypt unlocked 1793189000");
    expect(await check("doesn't fail")).toEqual([undefined, 4]);
    expect(world.issues.at(-1)?.comments.at(-1)).toMatch(/^Resolved after /);
  });

  it("fails the run and keeps the title when GitHub refuses a reaction, at the cost of one title later", async () => {
    // The exit codes of the check and of its unlock job, and the edits once GitHub answers again.
    const cases = [
      ["GET", 1, 1, 1],
      ["POST", 1, 0, 1],
      ["DELETE", 0, 1, 3],
    ] as const;
    for (const [method, checked, unlocked, edits] of cases) {
      const world = new World();
      world.config = config({
        environments: [{ ...PROD, crypt: { app: "example-app", server: "hetzner-example-app" } }],
      });
      const lines = "scheduled example-app crypt locked\nscheduled example-app crypt boot 7200";
      world.disks.set(SERVER_HOST, `${df(40)}${lines}\n`);
      const both = async () => {
        const codes = [
          await run(env(), world.io()),
          await run(env(), world.io(["--unlock-failed", "example-app/prod"])),
        ];
        world.later(15);
        expect(world.open()[0]?.title).toContain("unlock failed");
        return [method, ...codes, world.edits];
      };
      expect(await both()).toEqual([method, 0, 0, 1]);
      world.failReaction = method;
      expect(await both()).toEqual([method, checked, unlocked, 1]);
      world.failReaction = undefined;
      expect(await both()).toEqual([method, 0, 0, edits]);
      expect(await both()).toEqual([method, 0, 0, edits]);
    }
  });
});

/**
 * A server's log of controller actions, read by `command` as the check's key runs it, and the
 * issues that the scheduled check then has.
 */
async function alertServer(command: string) {
  const dir = await mkdtemp(join(tmpdir(), "opscrew-check-alerts-"));
  const root = spawnSync("sh", ["-c", 'cd "$1" && pwd', "sh", dir], {
    encoding: "utf8",
  }).stdout.trim();
  const ctrl = join(dir, "apps/example-app/.controllers");
  const log = join(ctrl, "actions.log");
  await mkdir(ctrl, { recursive: true });
  await mkdir(join(dir, "bin"));
  for (const name of ["flock", "docker"]) {
    await writeFile(join(dir, "bin", name), "#!/bin/sh\nexit 0\n");
  }
  spawnSync("sh", ["-c", 'chmod +x "$1"/bin/*', "sh", root]);
  const shell = (script: string, variables: Record<string, string> = {}) =>
    spawnSync("sh", ["-s"], {
      input: `PATH=${root}/bin:$PATH\n${script
        .replace(/^PATH=.*$/m, "")
        .replaceAll("/srv/apps", `${root}/apps`)}`,
      encoding: "utf8",
      env: { ...process.env, ...variables },
    });

  const KEY = "example-app/prod/controller/hetzner-example-app";
  const world = new World();
  world.config = config({
    environments: [{ ...PROD, controller: { app: "example-app", server: "hetzner-example-app" } }],
  });
  /** One scheduled check of what the server's log says now: the open alert's title. */
  const check = async () => {
    const read = shell(command);
    expect(read.status, read.stderr).toBe(0);
    const line = read.stdout.split("\n").find((l) => l.includes(" controller"));
    world.disks.set(SERVER_HOST, `${df(40)}${line}\n`);
    expect(await run(env(), world.io())).toBe(0);
    world.later(15);
    return world.open().find((issue) => issue.body.includes(KEY))?.title;
  };
  const append = async (
    controller: string,
    action: string,
    alertOwner: boolean,
    time = "2026-10-28T10:00:00Z",
  ) =>
    writeFile(
      log,
      `${JSON.stringify({ time, controller, recipeHash: "a".repeat(64), action, reason: "x", alertOwner, holder: "h" })}\n`,
      { flag: "a" },
    );
  const remove = () => rm(dir, { recursive: true, force: true });
  return { dir, root, ctrl, log, shell, world, check, append, remove };
}

describe.skipIf(!inShell("sha256sum") || !inShell("tail"))(
  "a crash-loop alert, from the server's log to the closed issue (#527)",
  () => {
    it("closes on `rollback --resume` and on a matching recipe, and never comes back after an autoscale refusal", async () => {
      const { dir, root, ctrl, log, shell, check, append, remove } =
        await alertServer(CHECK_COMMAND);
      try {
        // The rollback paused deploys: only the owner's resume closes it.
        await append("crash-loop", "rollback-once", true);
        await writeFile(join(ctrl, "paused"), "{}\n");
        expect(await check()).toContain("crash-loop controller rolled back");
        const [step] = planCrashLoopRearm({ app: "example-app" }).steps;
        if (step === undefined) throw new Error("no step");
        const resumed = shell(crashLoopStepScripts(step).apply);
        expect(resumed.status, resumed.stderr).toBe(0);
        expect(await check()).toBeUndefined();

        // An autoscale refusal takes over the issue; once it resolves, nothing older comes back.
        await append("autoscale", "refused-state", true);
        expect(await check()).toContain("autoscale controller refused");
        await append("autoscale", "scale-out", false);
        expect(await check()).toBeUndefined();

        // The recipe is changed by hand, then put back: the controller closes its own alert.
        const recipe = crashLoopRecipeText("example-app", {
          environment: "prod",
          server: "app",
          restartThreshold: 3,
          observationWindowSeconds: 300,
          previousReleaseSource: "recorded-digest",
          timerIntervalSec: 30,
          nodeImage: `node:24-alpine@sha256:${"1".repeat(64)}`,
        });
        await writeFile(join(dir, "bundle.mjs"), "// the decision program\n");
        const controller = async (text: string) => {
          await writeFile(join(ctrl, "crash-loop.json"), text);
          return shell(renderCrashLoopScript(), {
            OPSCREW_APP: "example-app",
            OPSCREW_DECISION_BUNDLE: `${root}/bundle.mjs`,
            OPSCREW_RECIPE_SHA256: sha256Hex(recipe),
            OPSCREW_BUNDLE_SHA256: sha256Hex("// the decision program\n"),
            OPSCREW_NODE_IMAGE: `node:24-alpine@sha256:${"1".repeat(64)}`,
          }).status;
        };
        expect(await controller(recipe.replace("300", "301"))).toBe(2);
        expect(await check()).toContain("crash-loop controller refused to run");
        expect(await controller(recipe)).toBe(0);
        expect(await controller(recipe)).toBe(0);
        expect(await check()).toBeUndefined();
        const lines = (await readFile(log, "utf8")).trim().split("\n");
        expect(lines.map((line) => JSON.parse(line).action)).toEqual([
          "rollback-once",
          "resumed",
          "refused-state",
          "scale-out",
          "recipe-changed",
          "resolved",
        ]);
      } finally {
        await remove();
      }
    });
  },
);

describe.skipIf(!inShell("tail"))("alerts that last, each said again every hour", () => {
  /**
   * `hours` of checks, a quarter of an hour apart, while each of `lasting` ([controller, action,
   * the minute of the hour it is said at]) stays. It returns the titles the issue had, in order.
   */
  async function hoursOf(
    server: Awaited<ReturnType<typeof alertServer>>,
    hours: number,
    lasting: [string, string, number][],
  ): Promise<(string | undefined)[]> {
    const titles: (string | undefined)[] = [];
    const end = server.world.clock.getTime() + hours * 3_600_000;
    let from = server.world.clock.getTime() - 900_000;
    while (server.world.clock.getTime() < end) {
      const now = server.world.clock.getTime();
      const due = lasting
        .map(([controller, action, minute]) => {
          const at = new Date(now);
          at.setUTCMinutes(minute, 0, 0);
          if (at.getTime() > now) at.setTime(at.getTime() - 3_600_000);
          return { controller, action, at };
        })
        .filter(({ at }) => at.getTime() > from)
        .sort((a, b) => a.at.getTime() - b.at.getTime());
      for (const { controller, action, at } of due) {
        await server.append(controller, action, true, at.toISOString().replace(".000Z", "Z"));
      }
      from = now;
      const title = await server.check();
      if (titles.length === 0 || titles.at(-1) !== title) titles.push(title);
    }
    return titles;
  }
  const comments = (server: Awaited<ReturnType<typeof alertServer>>) =>
    server.world.issues.flatMap((issue) => issue.comments);
  const said = (server: Awaited<ReturnType<typeof alertServer>>) =>
    server.world.clock.toISOString().replace(".000Z", "Z");

  it("keeps one issue and no comment while two controllers alert, over the end of a month", async () => {
    const server = await alertServer(STANDBY_CHECK_COMMAND);
    try {
      server.world.clock = new Date("2026-10-31T12:10:00.000Z");
      const titles = await hoursOf(server, 26, [
        ["autoscale", "refused-state", 5],
        ["crash-loop", "disarmed", 35],
      ]);
      // The autoscale one came first; then the crash loop, which comes before it for good.
      expect(titles).toHaveLength(2);
      expect(titles[0]).toContain("autoscale controller refused");
      expect(titles[1]).toContain("crash-loop controller saw a new crash loop");
      expect(comments(server)).toHaveLength(1);

      // The crash loop is over: what still lasts is said once more, and then nothing.
      await server.append("crash-loop", "resumed", false, said(server));
      const rest = await hoursOf(server, 6, [["autoscale", "refused-state", 5]]);
      expect(rest).toHaveLength(1);
      expect(rest[0]).toContain("autoscale controller refused");
      expect(comments(server)).toHaveLength(2);
      await server.append("autoscale", "scale-out", false, said(server));
      expect(await server.check()).toBeUndefined();
    } finally {
      await server.remove();
    }
  }, 120_000);

  it("keeps one issue and no comment while one controller has two alerts, and lets go of one that ended", async () => {
    const server = await alertServer(STANDBY_CHECK_COMMAND);
    try {
      server.world.clock = new Date("2027-02-28T12:10:00.000Z");
      const titles = await hoursOf(server, 26, [
        ["autoscale", "refused-budget", 5],
        ["autoscale", "refused-state", 35],
      ]);
      expect(titles).toHaveLength(2);
      expect(titles[0]).toContain("monthly budget cap");
      expect(titles[1]).not.toContain("monthly budget cap");
      expect(comments(server)).toHaveLength(1);

      // One of them ended. Its controller says nothing about that, as the other still lasts.
      const rest = await hoursOf(server, 6, [["autoscale", "refused-budget", 5]]);
      expect(rest).toHaveLength(2);
      expect(rest[1]).toContain("monthly budget cap");
      expect(comments(server)).toHaveLength(2);
      await server.append("autoscale", "resolved", false, said(server));
      expect(await server.check()).toBeUndefined();
    } finally {
      await server.remove();
    }
  }, 120_000);

  it("shows the newest alert of a crash loop, and of a recipe that was changed and put back", async () => {
    const server = await alertServer(STANDBY_CHECK_COMMAND);
    try {
      await server.append("crash-loop", "disarmed", true, "2026-10-28T11:50:00Z");
      await server.append("crash-loop", "rollback-once", true, "2026-10-28T11:55:00Z");
      expect(await server.check()).toContain("crash-loop controller rolled back");
      await server.append("crash-loop", "resumed", false, "2026-10-28T12:01:00Z");
      await server.append("autoscale", "refused-state", true, "2026-10-28T12:02:00Z");
      await server.append("autoscale", "recipe-changed", true, "2026-10-28T12:03:00Z");
      expect(await server.check()).toContain("autoscale controller refused to run");
      await server.append("autoscale", "refused-budget", true, "2026-10-28T12:16:00Z");
      expect(await server.check()).toContain("monthly budget cap");
      // Servers on demand cost money, so they come before what the copies wait for.
      await server.append("pool", "refused-state", true, "2026-10-28T12:31:00Z");
      expect(await server.check()).toContain("pool controller");
      await server.append("pool", "resolved", false, "2026-10-28T12:46:00Z");
      expect(await server.check()).toContain("monthly budget cap");
    } finally {
      await server.remove();
    }
  });
});
