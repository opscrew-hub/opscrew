// Feature 083 (T8312): `opscrew wordpress install` runs WordPress's installer in the app's running
// container through the host adapter, under a single-use hash-bound approval, and keeps the admin's
// password on this computer.
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { ApprovalRequest, CommandResult, RemoteExec } from "@opscrew/contracts";
import { OpsCrewError } from "@opscrew/core";
import { fakeSecret } from "@opscrew/core/testing";
import { type DeployPlan, DeployPlanSchema, writeArtifact } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { generatedValuesFile } from "../shared/app-secrets";
import { snapshotWorld, stagingPlan } from "../snapshot/__fixtures__/world";
import { makeFacts, portainerPlan, SERVER_IPV4, testPlan } from "../testing";
import { installWordPress, wordPressHash } from "./install";

const APP_ID = "a".repeat(64);
const IMAGE = "sha256:1111";

const PHP_FPM = {
  builder: "generated-dockerfile",
  chosen: "auto",
  reason: "PHP.",
  runtime: { language: "php", version: "8.4" },
  probe: "php",
  phpVersion: "8.4",
  phpRuntime: "php-fpm",
};

function wordPressPlan(build: Record<string, unknown> = PHP_FPM): DeployPlan {
  const base = testPlan({ deployed: true });
  return stagingPlan([], { fields: { app: { ...base.app, build } } });
}

interface FakeServer {
  installed: boolean;
  containers?: readonly { id: string; state: string }[];
  locked?: boolean;
  held?: string;
  installExit?: number;
  installStderr?: string;
  /** The install's own answer, instead of installing. */
  installStdout?: string;
  installTimedOut?: boolean;
  /** What each look at the app's start lock says, the last one from there on (free by default). */
  looks?: string[];
  /** Someone else installs WordPress between the check and the install. */
  installedMeanwhile?: boolean;
}

function fakeServer(server: FakeServer) {
  const calls: { command: string; input?: string }[] = [];
  const result = (stdout: string, exitCode = 0, stderr = ""): CommandResult => ({
    exitCode,
    stdout,
    stderr,
    timedOut: false,
  });
  const remote = (host: string): RemoteExec => ({
    host,
    async run(command, options) {
      calls.push({ command, ...(options?.input === undefined ? {} : { input: options.input }) });
      if (command.includes("app-control.read")) {
        const containers = server.containers ?? [{ id: APP_ID, state: "running" }];
        return result(
          [
            "===CONTAINERS===",
            ...containers.map((c) => `${c.id}|app|${c.state}|2026-12-17T08:00:00Z|${IMAGE}`),
            "===MARKER===",
            "absent",
            "===LOCK===",
            server.locked === true ? "held" : "free",
            "===HELD===",
            server.held === undefined ? "none" : `held ${server.held}`,
            "===ACTIVE_COPIES===",
            "absent",
            "===POOL_COPIES===",
            "===CONTROLLERS===",
            "===END===",
            "",
          ].join("\n"),
        );
      }
      if (command.includes("then echo busy; else echo free")) {
        const looks = server.looks ?? [];
        return result(`${(looks.length > 1 ? looks.shift() : looks[0]) ?? "free"}\n`);
      }
      if (command.includes("wordpress.check")) {
        return result(`opscrew-wordpress=${server.installed ? "installed" : "not-installed"}\n`);
      }
      if (command.includes("wordpress.install")) {
        if (server.installTimedOut === true) {
          return { exitCode: 124, stdout: "", stderr: "", timedOut: true };
        }
        if (server.installExit !== undefined) {
          return result("", server.installExit, server.installStderr ?? "");
        }
        if (server.installStdout !== undefined) return result(server.installStdout);
        if (server.installedMeanwhile === true) server.installed = true;
        const was = server.installed;
        server.installed = true;
        return result(`opscrew-wordpress=${was ? "installed" : "done"}\n`);
      }
      return result("");
    },
  });
  return { remote, calls };
}

async function world(o: {
  origin?: string;
  plan?: DeployPlan;
  framework?: string;
  files?: Record<string, string>;
  answer?: boolean;
}) {
  const plan = o.plan ?? wordPressPlan();
  const w = await snapshotWorld(plan, {
    answer: () => o.answer ?? true,
    ...(o.origin === undefined ? {} : { origin: o.origin }),
  });
  const { deps } = w;
  await writeArtifact("architecture", deps.paths.files.architecture, {
    schemaVersion: 1,
    generatedAt: "2026-12-17T09:00:00.000Z",
    generator: { tool: "opscrew", version: "0.0.0-test" },
    facts: makeFacts({
      name: plan.app.name,
      languages: ["php"],
      frameworks: [{ name: o.framework ?? "wordpress", path: "." }],
    }),
    summary: "A WordPress site.",
    risks: [],
    aiEnriched: false,
  });
  for (const [path, text] of Object.entries(o.files ?? { "wp-settings.php": "<?php\n" })) {
    await mkdir(dirname(join(deps.paths.root, path)), { recursive: true });
    await writeFile(join(deps.paths.root, path), text);
  }
  const requests: ApprovalRequest[] = [];
  const request = deps.approvals.request.bind(deps.approvals);
  deps.approvals.request = async (req) => {
    requests.push(req);
    return request(req);
  };
  return { ...w, plan, requests };
}

/** The classic site's install in the first test, as its hash covers it. */
const HASHED = {
  app: "",
  environment: "staging",
  container: { id: APP_ID, image: IMAGE },
  load: "/app/wp-load.php",
  path: "",
  title: "Ana's shop",
  user: "ana",
  email: "ana@example.com",
};

/** The Composer fixture's files detection reads: WordPress in public/wordpress (WordPlate's). */
const COMPOSER_FILES = {
  "composer.json": JSON.stringify({
    require: { "roots/wordpress": "7.2" },
    extra: { "wordpress-install-dir": "public/wordpress" },
  }),
  "public/wp-config.php": "<?php\n",
};

describe("wordPressHash", () => {
  it("changes with everything the install does", () => {
    const base = wordPressHash(HASHED);
    const changes: Partial<typeof HASHED>[] = [
      { app: "other" },
      { environment: "prod" },
      { container: { id: "b".repeat(64), image: IMAGE } },
      { container: { id: APP_ID, image: "sha256:2222" } },
      { load: "/app/web/wp/wp-load.php" },
      { path: "/wp" },
      { title: "Another" },
      { user: "bob" },
      { email: "bob@example.com" },
    ];
    for (const change of changes) {
      expect([change, wordPressHash({ ...HASHED, ...change })]).not.toEqual([change, base]);
    }
  });
});

describe("installWordPress", () => {
  it("installs a classic site once approved, with the password only on stdin, kept and handed back once", async () => {
    const w = await world({});
    const { remote, calls } = fakeServer({ installed: false });
    const password = fakeSecret("hcloud-token");
    const result = await installWordPress(w.deps, {
      title: "Ana's shop",
      user: "ana",
      email: "ana@example.com",
      services: { remote, github: w.services.github, password: () => password },
    });
    if (!result.installed) throw new Error("not installed");
    expect(result.password).toBe(password);
    expect(result.user).toBe("ana");
    expect(result.loginPath).toBe("/wp-login.php");

    // The approval: a single-use remote-exec plan bound to the container, the site and its admin.
    const [req] = w.requests;
    expect(req?.kind).toBe("remote-exec");
    expect(req?.title).toBe(`Install WordPress for ${w.plan.app.name} in staging`);
    expect(req?.details).toContain("never through the browser");
    expect(req?.details).not.toContain(password);
    expect(req?.planHash).toBe(wordPressHash({ ...HASHED, app: w.plan.app.name }));

    // Only the server's own address, a read, the check and the install; the password only on stdin.
    const install = calls.find((c) => c.command.includes("wordpress.install"));
    expect(install?.command).not.toContain(password);
    expect(JSON.parse(install?.input ?? "{}")).toMatchObject({
      mode: "install",
      load: "/app/wp-load.php",
      path: "",
      password,
    });
    for (const call of calls.filter((c) => c !== install)) {
      expect(`${call.command}${call.input ?? ""}`).not.toContain(password);
    }

    // Kept with the generated values, never in the audit log, and masked in OpsCrew's text.
    // Kept as finished once the install said done.
    const kept = JSON.parse(await readFile(generatedValuesFile(w.deps), "utf8"));
    expect(kept.wordpressAdmin).toEqual({ user: "ana", password });
    const audit = JSON.stringify(w.deps.audit.entries);
    expect(audit).toContain("install wordpress");
    expect(audit).not.toContain(password);
    expect(w.deps.redactor.redact(`x ${password} y`)).not.toContain(password);
  });

  it("reports an installed site without asking, installing or making a password", async () => {
    const w = await world({});
    const { remote, calls } = fakeServer({ installed: true });
    const result = await installWordPress(w.deps, {
      user: "ana",
      email: "ana@example.com",
      services: { remote, github: w.services.github },
    });
    expect(result).toEqual({
      installed: false,
      summary: "WordPress is already installed in staging. Nothing was changed.",
    });
    expect(w.requests).toEqual([]);
    expect(calls.some((c) => c.command.includes("wordpress.install"))).toBe(false);
    await expect(readFile(generatedValuesFile(w.deps), "utf8")).rejects.toThrow();
  });

  it("changes nothing when the user says no", async () => {
    const w = await world({ answer: false });
    const { remote, calls } = fakeServer({ installed: false });
    await expect(
      installWordPress(w.deps, {
        user: "ana",
        email: "ana@example.com",
        services: { remote, github: w.services.github },
      }),
    ).rejects.toMatchObject({ code: "APPROVAL_REFUSED" });
    expect(calls.some((c) => c.command.includes("wordpress.install"))).toBe(false);
    await expect(readFile(generatedValuesFile(w.deps), "utf8")).rejects.toThrow();
    expect(JSON.stringify(w.deps.audit.entries)).toContain("wordpress install refused");
  });

  it("reuses the kept password after an install that failed, and masks it in the error", async () => {
    const w = await world({});
    const password = fakeSecret("hcloud-token");
    const failing = fakeServer({
      installed: false,
      installExit: 84,
      installStderr: `Error establishing a database connection ${password}\n`,
    });
    const error = await installWordPress(w.deps, {
      user: "ana",
      email: "ana@example.com",
      services: { remote: failing.remote, github: w.services.github, password: () => password },
    }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(OpsCrewError);
    expect((error as Error).message).toContain("Error establishing a database connection");
    expect((error as Error).message).not.toContain(password);

    const working = fakeServer({ installed: false });
    const result = await installWordPress(w.deps, {
      user: "ana",
      email: "ana@example.com",
      services: {
        remote: working.remote,
        github: w.services.github,
        password: () => "another-password-never-used",
      },
    });
    expect(result.installed && result.password).toBe(password);
  });

  it("gives Bedrock's login path and WordPress's folder in web/wp", async () => {
    const w = await world({
      files: { "config/application.php": "<?php\n", "web/wp-config.php": "<?php\n" },
    });
    const { remote, calls } = fakeServer({ installed: false });
    const result = await installWordPress(w.deps, {
      user: "ana",
      email: "ana@example.com",
      services: { remote, github: w.services.github },
    });
    expect(result.installed && result.loginPath).toBe("/wp/wp-login.php");
    const check = calls.find((c) => c.command.includes("wordpress.check"));
    expect(JSON.parse(check?.input ?? "{}")).toEqual({
      mode: "check",
      load: "/app/web/wp/wp-load.php",
      path: "/wp",
    });
  });

  it("gives the Composer layout's folder and login path (WordPress in public/wordpress)", async () => {
    const w = await world({ files: COMPOSER_FILES });
    const { remote, calls } = fakeServer({ installed: false });
    const result = await installWordPress(w.deps, {
      user: "ana",
      email: "ana@example.com",
      services: { remote, github: w.services.github },
    });
    expect(result.installed && result.loginPath).toBe("/wordpress/wp-login.php");
    const install = calls.find((c) => c.command.includes("wordpress.install"));
    expect(JSON.parse(install?.input ?? "{}")).toMatchObject({
      load: "/app/public/wordpress/wp-load.php",
      path: "/wordpress",
    });
  });

  it("never reuses the password of a finished install, and names it when the site is installed", async () => {
    const w = await world({});
    const first = fakeSecret("hcloud-token", "first");
    await installWordPress(w.deps, {
      user: "ana",
      email: "ana@example.com",
      services: {
        remote: fakeServer({ installed: false }).remote,
        github: w.services.github,
        password: () => first,
      },
    });
    // The site is installed now: the kept admin is named, without its password.
    const again = await installWordPress(w.deps, {
      user: "ana",
      email: "ana@example.com",
      services: { remote: fakeServer({ installed: true }).remote, github: w.services.github },
    });
    expect(again.installed).toBe(false);
    if (again.installed) throw new Error("installed");
    expect(again.summary).toContain("the admin ana it made");
    expect(again.summary).toContain(generatedValuesFile(w.deps));
    expect(again.summary).not.toContain(first);

    // A fresh database (the site made again): a new password, never the finished one.
    const second = fakeSecret("hcloud-token", "second");
    const fresh = await installWordPress(w.deps, {
      user: "ana",
      email: "ana@example.com",
      services: {
        remote: fakeServer({ installed: false }).remote,
        github: w.services.github,
        password: () => second,
      },
    });
    expect(fresh.installed && fresh.password).toBe(second);
  });

  it("names the admin and the file when the install timed out, since it may finish anyway", async () => {
    const w = await world({});
    const password = fakeSecret("hcloud-token");
    const error = await installWordPress(w.deps, {
      user: "ana",
      email: "ana@example.com",
      services: {
        remote: fakeServer({ installed: false, installTimedOut: true }).remote,
        github: w.services.github,
        password: () => password,
      },
    }).catch((e: unknown) => e);
    expect((error as Error).message).toContain("did not finish within 3 minutes");
    expect((error as OpsCrewError).hint).toContain("the admin is ana");
    expect((error as OpsCrewError).hint).toContain(generatedValuesFile(w.deps));
    expect(JSON.stringify(error)).not.toContain(password);
    // Still pending: the next run reuses it, and an installed site names it as unfinished.
    const kept = JSON.parse(await readFile(generatedValuesFile(w.deps), "utf8"));
    expect(kept.wordpressAdmin).toEqual({ user: "ana", password, pending: true });
    const installed = await installWordPress(w.deps, {
      user: "ana",
      email: "ana@example.com",
      services: { remote: fakeServer({ installed: true }).remote, github: w.services.github },
    });
    expect(!installed.installed && installed.summary).toContain("may not have finished");
  });

  it("says the install may have finished only when it may have: a timeout or an unknown failure", async () => {
    const w = await world({});
    const fail = (server: Parameters<typeof fakeServer>[0]) =>
      installWordPress(w.deps, {
        user: "ana",
        email: "ana@example.com",
        services: { remote: fakeServer(server).remote, github: w.services.github },
      }).then(
        () => new OpsCrewError("COMMAND_FAILED", "it installed"),
        (e: unknown) => e as OpsCrewError,
      );
    const ANYWAY = "If the install finished anyway";
    for (const exit of [85, 75, 76, 77, 126, 127]) {
      const error = await fail({ installed: false, installExit: exit });
      expect(error).toBeInstanceOf(OpsCrewError);
      expect(error.message).toMatch(/not installed|no PHP command line/);
      expect(error.hint ?? "").not.toContain(ANYWAY);
    }
    for (const server of [
      { installed: false, installTimedOut: true },
      { installed: false, installExit: 1, installStderr: "PHP Fatal error: x\n" },
    ]) {
      const error = await fail(server);
      expect(error.hint).toContain(`${ANYWAY}, the admin is ana`);
      expect(error.hint).toContain(generatedValuesFile(w.deps));
    }
  });

  it("says plainly when the installer gives an unknown answer", async () => {
    const w = await world({});
    await expect(
      installWordPress(w.deps, {
        user: "ana",
        email: "ana@example.com",
        services: {
          remote: fakeServer({ installed: false, installStdout: "opscrew-wordpress=maybe\n" })
            .remote,
          github: w.services.github,
        },
      }),
    ).rejects.toThrow(/unknown answer/);
  });

  it("reports a site installed in the meantime, removing only the password it made", async () => {
    const w = await world({});
    const result = await installWordPress(w.deps, {
      user: "ana",
      email: "ana@example.com",
      services: {
        remote: fakeServer({ installed: false, installedMeanwhile: true }).remote,
        github: w.services.github,
      },
    });
    expect(!result.installed && result.summary).toContain("in the meantime");
    const kept = JSON.parse(
      (await readFile(generatedValuesFile(w.deps), "utf8").catch(() => "{}")) || "{}",
    );
    expect(kept.wordpressAdmin).toBeUndefined();

    // A pending one from an earlier run stays: it may be the one that installed the site.
    const earlier = { user: "ana", password: fakeSecret("hcloud-token"), pending: true as const };
    await writeFile(
      generatedValuesFile(w.deps),
      `${JSON.stringify({ wordpressAdmin: earlier })}\n`,
    );
    await installWordPress(w.deps, {
      user: "ana",
      email: "ana@example.com",
      services: {
        remote: fakeServer({ installed: false, installedMeanwhile: true }).remote,
        github: w.services.github,
      },
    });
    const still = JSON.parse(await readFile(generatedValuesFile(w.deps), "utf8"));
    expect(still.wordpressAdmin).toEqual(earlier);
  });

  it("masks the app's own values in what the container prints", async () => {
    const w = await world({});
    const secret = fakeSecret("hcloud-token", "app");
    await mkdir(dirname(generatedValuesFile(w.deps)), { recursive: true });
    await writeFile(
      generatedValuesFile(w.deps),
      `${JSON.stringify({ env: { API_SECRET: secret } })}\n`,
    );
    const error = await installWordPress(w.deps, {
      user: "ana",
      email: "ana@example.com",
      services: {
        remote: fakeServer({ installed: false, installExit: 84, installStderr: `bad ${secret}\n` })
          .remote,
        github: w.services.github,
      },
    }).catch((e: unknown) => e);
    expect((error as Error).message).toContain("bad");
    expect((error as Error).message).not.toContain(secret);
  });

  it("refuses before reaching the server: another runtime, no WordPress, a bad admin", async () => {
    const cases: [Parameters<typeof world>[0], { user: string; email: string }, RegExp][] = [
      [
        { plan: wordPressPlan({ ...PHP_FPM, phpRuntime: "frankenphp" }) },
        { user: "ana", email: "ana@example.com" },
        /PHP-FPM image/,
      ],
      [{ framework: "laravel" }, { user: "ana", email: "ana@example.com" }, /no WordPress site/],
      [{}, { user: "ana smith", email: "ana@example.com" }, /--admin-user/],
      [{}, { user: "ana", email: "nope" }, /--admin-email/],
      [
        {
          plan: stagingPlan([], {
            base: portainerPlan(),
            fields: { app: { ...portainerPlan().app, build: PHP_FPM } },
          }),
        },
        { user: "ana", email: "ana@example.com" },
        /installs WordPress on a server/,
      ],
      [{}, { user: "ana", email: "ana@" }, /--admin-email must be an email address/],
    ];
    for (const [setup, admin, message] of cases) {
      const w = await world(setup);
      const { remote, calls } = fakeServer({ installed: false });
      await expect(
        installWordPress(w.deps, { ...admin, services: { remote, github: w.services.github } }),
      ).rejects.toThrow(message);
      expect(calls).toEqual([]);
    }
  });

  it("refuses while a deploy holds the app, or when the app isn't running", async () => {
    for (const [server, message] of [
      [{ installed: false, locked: true }, /changing the app right now/],
      [{ installed: false, held: "restore" }, /A restore holds the app/],
      [{ installed: false, held: "move m1" }, /A move of the app holds the app/],
      [{ installed: false, held: "promotion db:1" }, /A database promotion holds the app/],
      [
        {
          installed: false,
          containers: [
            { id: APP_ID, state: "running" },
            { id: "b".repeat(64), state: "running" },
          ],
        },
        /2 running copies/,
      ],
      [{ installed: false, containers: [{ id: APP_ID, state: "exited" }] }, /isn't running/],
    ] as const) {
      const w = await world({});
      const { remote, calls } = fakeServer(server);
      await expect(
        installWordPress(w.deps, {
          user: "ana",
          email: "ana@example.com",
          services: { remote, github: w.services.github },
        }),
      ).rejects.toThrow(message);
      expect(calls.some((c) => c.command.includes("wordpress."))).toBe(false);
      expect(w.requests).toEqual([]);
    }
  });

  it("the server it reaches is the app's", async () => {
    const w = await world({});
    const hosts: string[] = [];
    const { remote } = fakeServer({ installed: true });
    await installWordPress(w.deps, {
      user: "ana",
      email: "ana@example.com",
      services: {
        remote: (host) => {
          hosts.push(host);
          return remote(host);
        },
        github: w.services.github,
      },
    });
    expect(new Set(hosts)).toEqual(new Set([SERVER_IPV4]));
  });

  describe("for a repository on GitLab, where OpsCrew can't see the deploys", () => {
    const install = async (
      looks: string[],
      o: { interactive?: boolean; answer?: boolean } = {},
    ) => {
      const github = wordPressPlan();
      const w = await world({
        plan: DeployPlanSchema.parse({
          ...github,
          supplyChain: { ...github.supplyChain, sign: false },
          cicd: {
            provider: "gitlab-ci",
            registry: "gitlab-registry",
            workflowPath: ".gitlab-ci.yml",
            branch: "main",
            deployTags: { enabled: false },
          },
        }),
        origin: "https://gitlab.com/acme/shop.git",
        ...(o.answer === undefined ? {} : { answer: o.answer }),
      });
      Object.assign(w.deps, { interactive: o.interactive === true });
      const { remote, calls } = fakeServer({ installed: false, looks });
      const error = await installWordPress(w.deps, {
        user: "ana",
        email: "ana@example.com",
        services: { remote },
      }).then(
        () => undefined,
        (caught: Error) => caught,
      );
      const installed = calls.some((c) => c.command.includes("wordpress.install"));
      return { error, installed, requests: w.requests };
    };

    it("looks at the app's lock before the approval, and again right before the install", async () => {
      const before = await install(["busy"]);
      expect(before.error?.message).toContain("is at work on the app's server");
      expect(before.requests).toEqual([]);
      const after = await install(["free", "busy"]);
      expect(after.error?.message).toContain("is at work on the app's server");
      expect(after.requests).toHaveLength(1);
      expect([before.installed, after.installed]).toEqual([false, false]);
      const free = await install(["free"]);
      expect(free.error).toBeUndefined();
      expect(free.installed).toBe(true);
    });

    it("says in the approval when the server can't tell either, and refuses a script", async () => {
      const asked = await install(["?"], { interactive: true, answer: false });
      expect(asked.requests[0]?.details).toContain(
        "OpsCrew could not see on the app's server whether a deploy is at work there either",
      );
      const script = await install(["?"]);
      expect(script.error?.message).toContain("could not see on the app's server");
      expect(script.requests).toEqual([]);
    });
  });
});
