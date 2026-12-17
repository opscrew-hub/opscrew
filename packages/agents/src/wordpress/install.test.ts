// Feature 083 (T8312): `opscrew wordpress install` runs WordPress's installer in the app's running
// container through the host adapter, under a single-use hash-bound approval, and keeps the admin's
// password on this computer.
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { ApprovalRequest, CommandResult, RemoteExec } from "@opscrew/contracts";
import { OpsCrewError } from "@opscrew/core";
import { fakeSecret } from "@opscrew/core/testing";
import { type DeployPlan, writeArtifact } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { generatedValuesFile } from "../shared/app-secrets";
import { snapshotWorld, stagingPlan } from "../snapshot/__fixtures__/world";
import { makeFacts, SERVER_IPV4, testPlan } from "../testing";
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
  installExit?: number;
  installStderr?: string;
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
            "none",
            "===ACTIVE_COPIES===",
            "absent",
            "===POOL_COPIES===",
            "===CONTROLLERS===",
            "===END===",
            "",
          ].join("\n"),
        );
      }
      if (command.includes("wordpress.check")) {
        return result(`opscrew-wordpress=${server.installed ? "installed" : "not-installed"}\n`);
      }
      if (command.includes("wordpress.install")) {
        if (server.installExit !== undefined) {
          return result("", server.installExit, server.installStderr ?? "");
        }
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
  plan?: DeployPlan;
  framework?: string;
  files?: Record<string, string>;
  answer?: boolean;
}) {
  const plan = o.plan ?? wordPressPlan();
  const w = await snapshotWorld(plan, { answer: () => o.answer ?? true });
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
    expect(req?.planHash).toBe(
      wordPressHash({
        app: w.plan.app.name,
        environment: "staging",
        container: { id: APP_ID, image: IMAGE },
        load: "/app/wp-load.php",
        title: "Ana's shop",
        user: "ana",
        email: "ana@example.com",
      }),
    );

    // Only the server's own address, a read, the check and the install; the password only on stdin.
    const install = calls.find((c) => c.command.includes("wordpress.install"));
    expect(install?.command).not.toContain(password);
    expect(JSON.parse(install?.input ?? "{}")).toMatchObject({
      mode: "install",
      load: "/app/wp-load.php",
      password,
    });
    for (const call of calls.filter((c) => c !== install)) {
      expect(`${call.command}${call.input ?? ""}`).not.toContain(password);
    }

    // Kept with the generated values, never in the audit log, and masked in OpsCrew's text.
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
      installExit: 255,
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
    });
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
});
