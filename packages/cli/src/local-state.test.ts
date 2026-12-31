import { randomBytes } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { ownPlan } from "@opscrew/agents/testing";
import { writeArtifact } from "@opscrew/plan-schema";
import type { Command } from "commander";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createProgram } from "./program";
import { createTestContext } from "./test-context";
import {
  GIT,
  GitOnlyRunner,
  git,
  projectContext,
  run,
  type TempProject,
  tempProject,
} from "./ui/__fixtures__/harness";

/**
 * What every command does in a repository that committed OpsCrew's records. `stops`: before it
 * reads one. `goes on`: it uses none, and says so with `localState: "unused"`. `no record`: it
 * reads none and gets no phase's dependencies. A new command has to be put here.
 */
const GOES_ON = ["analyze", "init", "plugin add", "plugin list", "plugin remove", "scan"];
const NO_RECORD = [
  "app add",
  "bug-report prepare",
  "bug-report publish",
  "bug-report search",
  "bug-report status",
  "credentials list",
  "credentials remove",
  "credentials set",
  // The scheduled check and the deploy run these in CI, with the job's own login and flags only.
  "k8s check",
  "k8s ci-deploy",
  "mcp",
  "mcp install",
  "mcp uninstall",
  "providers",
  "workflows check",
];
const DIGEST = `ghcr.io/example/shop@sha256:${"0".repeat(64)}`;
/** An SSH public key of nobody's: the join request only has to be well-formed. */
const PUBLIC_KEY = `ssh-ed25519 ${Buffer.concat([
  Buffer.from([0, 0, 0, 11]),
  Buffer.from("ssh-ed25519"),
  Buffer.from([0, 0, 0, 32]),
  randomBytes(32),
]).toString("base64")}`;
const JOIN_REQUEST = {
  schemaVersion: 1,
  kind: "opscrew-join-request",
  app: "inventory",
  environment: "prod",
  repository: "example/inventory",
  publicKey: PUBLIC_KEY,
  first: { environment: "prod", name: "shop" },
};
const MAIL_VARS = "host=SMTP_HOST,port=SMTP_PORT,from=MAIL_FROM";
/** The arguments a command needs to get as far as its project. */
const ARGUMENTS: Record<string, string[]> = {
  "addon disable": ["monitoring"],
  "addon enable": ["monitoring"],
  "addon open": ["monitoring"],
  "app remove": ["."],
  "canary start": ["--image", DIGEST],
  "canary set": ["--percent", "10"],
  "domain auto-renew": ["on"],
  "domain buy": ["shopapp.com"],
  "domain connect": ["shopapp.com"],
  "env add": ["staging"],
  "env set": ["prod", "--from", "main"],
  "mail dns": ["--dmarc", "none"],
  "mail test": ["--to", "admin@example.com", "--tls", "implicit", "--vars", MAIL_VARS],
  "preview destroy": ["42"],
  "preview logs": ["42"],
  promote: ["--to", "staging"],
  publish: ["--to", "github"],
  restore: ["20261106T190000Z"],
  "runner host add": ["home", "--ssh", "root@203.0.113.9"],
  "runner host set": ["home", "--harden", "ssh"],
  "shares export": ["--out", "../facts.json"],
  "shares join": ["--request", JSON.stringify(JOIN_REQUEST)],
  "snapshot drill schedule": ["on"],
  "snapshot offsite": ["on", "--to", "r2"],
  "snapshot schedule": ["on"],
  "values set": ["API_URL"],
  "vpn mesh": ["tailscale"],
  "wordpress install": ["--admin-user", "admin", "--admin-email", "admin@example.com"],
};

function leaves(command: Command, at: string[] = []): { name: string; command: Command }[] {
  return command.commands.flatMap((child) => {
    const here = [...at, child.name()];
    const below = leaves(child, here);
    // A group can also be a command of its own (`opscrew rotate`, `opscrew mcp`).
    const acts = "_actionHandler" in child && typeof child._actionHandler === "function";
    return acts || below.length === 0
      ? [{ name: here.join(" "), command: child }, ...below]
      : below;
  });
}

const COMMANDS = leaves(createProgram(createTestContext())).filter(({ name }) => name !== "help");

function argumentsOf(name: string, command: Command): string[] {
  const needed = command.registeredArguments.filter((argument) => argument.required).map(() => "x");
  return [...name.split(" "), ...(ARGUMENTS[name] ?? needed)];
}

let project: TempProject;

beforeAll(async () => {
  project = await tempProject();
  await writeArtifact(
    "plan",
    path.join(project.root, "opscrew", "plan.yaml"),
    ownPlan({ deployed: true }),
  );
  await mkdir(path.join(project.root, ".opscrew"));
  await writeFile(path.join(project.root, ".opscrew", "server.json"), "{}");
  await git(project.env, project.root, "init", "-q");
  await git(project.env, project.root, "add", "-f", ".");
  await git(project.env, project.root, "commit", "-q", "-m", "app");
});
afterAll(() => project.cleanup());

describe.skipIf(GIT === undefined)("a repository that committed OpsCrew's records", () => {
  it("lists only commands there are", () => {
    const names = COMMANDS.map(({ name }) => name);
    for (const name of [...GOES_ON, ...NO_RECORD, ...Object.keys(ARGUMENTS)]) {
      expect(names).toContain(name);
    }
  });

  it("stops every command that isn't listed as using no record", async () => {
    const others: string[] = [];
    for (const { name, command } of COMMANDS) {
      if (GOES_ON.includes(name) || NO_RECORD.includes(name)) continue;
      const runner = new GitOnlyRunner();
      // It asks for a terminal before it looks at the project.
      const interactive = name === "wordpress install";
      const ctx = projectContext(project, { interactive, services: { runner } });
      const code = await run(ctx, ...argumentsOf(name, command));
      const said = `${ctx.errors}${ctx.output}`;
      const stopped =
        code !== 0 && /OpsCrew's own records in Git \(\.opscrew\/server\.json\)/.test(said);
      const reached = [
        ...ctx.fetchUrls,
        ...runner.calls.filter((call) => !/^git/.test(call[0] ?? "")),
      ];
      if (!stopped || reached.length > 0) {
        others.push(`${name} [${code}] ${JSON.stringify(reached)}: ${said.trim().slice(0, 300)}`);
      }
    }
    expect(others).toEqual([]);
  });

  it.each(["scan --offline", "init --offline", "analyze --no-ai", "plugin list"])(
    "%s goes on",
    async (line) => {
      const ctx = projectContext(project);
      await run(ctx, ...line.split(" "));
      const said = `${ctx.errors}${ctx.output}`;
      if (line.startsWith("init")) {
        // The way out is one of its checks, and the recorded server is not read.
        expect(said.match(/OpsCrew's own records in Git/g)?.length).toBeGreaterThan(0);
        expect(said).toContain("git rm -r --cached .opscrew");
      } else {
        expect(said).not.toContain("own records in Git");
      }
    },
  );
});

it.skipIf(GIT === undefined)(
  "OPSCREW_STATE_RESTORED=1 vouches for records a job unpacked, never for tracked ones",
  async () => {
    const other = await tempProject();
    try {
      await git(other.env, other.root, "init", "-q");
      await mkdir(path.join(other.root, ".opscrew"));
      await writeFile(path.join(other.root, ".opscrew", "server.json"), '{"schemaVersion":1}');
      const said = async (where: TempProject, env: Record<string, string>) => {
        const ctx = projectContext({ ...where, env: { ...where.env, ...env } });
        await run(ctx, "status");
        return `${ctx.errors}${ctx.output}`;
      };
      expect(await said(other, {})).toContain("nothing on this computer shows");
      const restored = { OPSCREW_STATE_RESTORED: "1" };
      expect(await said(other, restored)).not.toContain("OpsCrew's own records");
      expect(await said(project, restored)).toContain("own records in Git");
    } finally {
      await other.cleanup();
    }
  },
);
