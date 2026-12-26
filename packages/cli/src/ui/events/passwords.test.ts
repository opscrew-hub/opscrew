// T9605: in event mode, the commands that ask a password ask it before any change, so a client
// that declines it leaves everything as it was; the commands that read standard input themselves
// refuse there, since it carries the client's answers.
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { recordServerAddress } from "@opscrew/agents";
import { FakeAddonServer, firstAppLook, SERVER_IPV4, testPlan } from "@opscrew/agents/testing";
import {
  credentialsFile,
  FOLDER_NAMES_FILE,
  OpsCrewError,
  PROJECT_ID_MARKER,
  resolveProjectPaths,
} from "@opscrew/core";
import { fakeSecret } from "@opscrew/core/testing";
import { writeArtifact } from "@opscrew/plan-schema";
import { afterEach, describe, expect, it, vi } from "vitest";
import { withServices } from "../../deps";
import { printError } from "../../exit";
import { inEnvironment, withEnvironments } from "../__fixtures__/environments";
import { projectContext, type TempProject, tempProject } from "../__fixtures__/harness";
import { runEvents } from "./__fixtures__/client";
import { resultLine } from "./result";

let project: TempProject | undefined;
afterEach(async () => {
  await project?.cleanup();
  project = undefined;
});

/**
 * Every file under `dir` but git's own, with its content: what a refused run leaves as it was. The
 * project home's `project-id` and `folder-names` are left out: every command that builds its phase
 * deps writes them when missing (`prepareProjectHome`), in a terminal too, before it asks anything.
 * They hold only the home folder's names.
 */
async function files(dir: string): Promise<Map<string, string>> {
  const found = new Map<string, string>();
  for (const entry of await readdir(dir, { recursive: true, withFileTypes: true })) {
    const file = path.join(entry.parentPath, entry.name);
    if (!entry.isFile() || [PROJECT_ID_MARKER, FOLDER_NAMES_FILE].includes(entry.name)) continue;
    if (file.split(path.sep).includes(".git")) continue;
    found.set(file, await readFile(file, "utf8"));
  }
  return found;
}

/** The `result` of a run stopped at a declined password question. */
const declined = {
  type: "result",
  ok: false,
  exitCode: 1,
  code: "INTERACTIVE_REQUIRED",
  message: expect.stringContaining("opscrew-vscode declined the password question"),
  // The run's own command, without the --ui options.
  hint: expect.stringMatching(
    /^Run `opscrew (?!.*--ui)[^`]+` in a terminal: it asks for the password there\.$/,
  ),
};

/** A deployed app with a staging environment beside prod. */
async function stagingProject(): Promise<TempProject> {
  const prod = testPlan({ deployed: true, domain: "example.com" });
  project = await withEnvironments({ staging: inEnvironment(prod, "staging") }, prod);
  return project;
}

describe("password questions in event mode", () => {
  it("env set --basic-auth: a declined password stops it before the plan or the hash is written", async () => {
    const p = await stagingProject();
    const before = await files(p.dir);
    const ctx = projectContext(p);
    const { code, lines } = await runEvents(
      ctx,
      [{ id: 1, decline: true }],
      "env",
      "set",
      "staging",
      "--basic-auth",
      "reviewer",
    );
    expect(code).toBe(1);
    expect(lines.filter((line) => line.type !== "hello" && line.type !== "progress")).toEqual([
      {
        type: "ask",
        id: 1,
        kind: "password",
        message:
          "HTTP Basic Auth password for reviewer on staging (min 12 chars; hashed locally with bcrypt, never committed)",
      },
      declined,
    ]);
    expect(await files(p.dir)).toEqual(before);
  });

  it("secrets restore: with --ui-passwords decline it stops at the age key, before writing a file", async () => {
    const p = await stagingProject();
    const before = await files(p.dir);
    const ctx = projectContext(p);
    const { code, lines } = await runEvents(
      ctx,
      [],
      "--ui-passwords",
      "decline",
      "secrets",
      "restore",
      "--env",
      "staging",
    );
    expect(code).toBe(1);
    expect(lines.filter((line) => line.type === "ask")).toEqual([]);
    expect(lines.at(-1)).toEqual(declined);
    expect(await files(p.dir)).toEqual(before);
  });

  it("addon enable grafana-cloud: a declined token stops it before the server is reached", async () => {
    project = await tempProject();
    const paths = resolveProjectPaths(project.root, { env: project.env });
    await writeArtifact("plan", paths.files.plan, testPlan({ deployed: true, userSecret: false }));
    await recordServerAddress(paths, { ipv4: SERVER_IPV4 });
    const otherApps = await firstAppLook(paths);
    const host = new FakeAddonServer();
    const before = await files(project.dir);
    const ctx = withServices(projectContext(project), {
      addon: { deployRemote: host.shell, applyHost: host.apply, otherApps },
    });
    const { code, lines } = await runEvents(
      ctx,
      [],
      "--ui-passwords",
      "decline",
      "addon",
      "enable",
      "grafana-cloud",
      "--metrics-url",
      "https://prometheus-prod-01-eu-west-0.grafana.net/api/prom/push",
      "--metrics-user",
      "1234567",
      "--logs-url",
      "https://logs-prod-012.grafana.net/loki/api/v1/push",
      "--logs-user",
      "7654321",
    );
    expect(code).toBe(1);
    expect(lines.at(-1)).toEqual(declined);
    expect(host.commands).toEqual([]);
    expect(host.applies).toEqual([]);
    expect(await files(project.dir)).toEqual(before);
  });
});

describe("OpsCrew's stored tokens in event mode", () => {
  it("credentials set asks the client for the token, never reading its answers as the value", async () => {
    project = await tempProject();
    const token = fakeSecret("hcloud-token");
    const read = vi.fn(async () => "never read");
    const ctx = withServices(projectContext(project), { valueInput: { isTTY: false, read } });
    const { code, lines } = await runEvents(
      ctx,
      [{ id: 1, value: token }],
      "credentials",
      "set",
      "HCLOUD_TOKEN",
    );
    expect(code).toBe(0);
    expect(read).not.toHaveBeenCalled();
    expect(lines.filter((line) => line.type === "ask")).toEqual([
      expect.objectContaining({ kind: "password", id: 1 }),
    ]);
    expect(JSON.stringify(lines)).not.toContain(token);
    const file = credentialsFile({ homeDir: project.env.OPSCREW_HOME as string });
    expect(await readFile(file, "utf8")).toContain(token);
  });

  it("credentials set saves nothing when the client declines", async () => {
    project = await tempProject();
    const { code, lines } = await runEvents(
      projectContext(project),
      [],
      "--ui-passwords",
      "decline",
      "credentials",
      "set",
      "HCLOUD_TOKEN",
    );
    expect(code).toBe(1);
    expect(lines.at(-1)).toEqual(declined);
    const file = credentialsFile({ homeDir: project.env.OPSCREW_HOME as string });
    await expect(readFile(file, "utf8")).rejects.toThrow();
  });

  it("a missing token's result names the command that stores it, as the terminal does", async () => {
    project = await tempProject();
    const ctx = projectContext(project);
    ctx.credentialsFile = credentialsFile({ homeDir: project.env.OPSCREW_HOME as string });
    const error = new OpsCrewError("CREDENTIALS_MISSING", "HCLOUD_TOKEN is not set.", {
      hint: "Set HCLOUD_TOKEN.",
    });
    ctx.ui = "events";
    printError(ctx, error);
    const line = resultLine(ctx, 1, { ended: error });
    expect(line.hint).toMatch(/^Set HCLOUD_TOKEN\. .*npx opscrew credentials set HCLOUD_TOKEN/);
  });
});

describe("standard input in event mode", () => {
  it("values set refuses before reading standard input, naming the terminal command", async () => {
    const p = await stagingProject();
    const read = vi.fn(async () => "never read");
    const ctx = withServices(projectContext(p), { valueInput: { isTTY: false, read } });
    const { code, lines } = await runEvents(
      ctx,
      [],
      "values",
      "set",
      "--env",
      "staging",
      "STRIPE_SECRET_KEY",
    );
    expect(code).toBe(1);
    expect(read).not.toHaveBeenCalled();
    expect(lines.slice(1)).toEqual([
      {
        type: "result",
        ok: false,
        exitCode: 1,
        code: "INTERACTIVE_REQUIRED",
        message:
          "`opscrew values set` reads the value from standard input, which carries the client's answers in event mode. Nothing was changed.",
        hint: "Run `opscrew values set --env staging STRIPE_SECRET_KEY` in a terminal, or give the values in a file with `--from-file <file>`.",
      },
    ]);
  });

  it("env set --basic-auth-stdin refuses before reading standard input, naming the terminal command", async () => {
    const p = await stagingProject();
    const before = await files(p.dir);
    const { code, lines } = await runEvents(
      projectContext(p),
      [],
      "env",
      "set",
      "staging",
      "--basic-auth",
      "reviewer",
      "--basic-auth-stdin",
    );
    expect(code).toBe(1);
    expect(lines.slice(1)).toEqual([
      {
        type: "result",
        ok: false,
        exitCode: 1,
        code: "INTERACTIVE_REQUIRED",
        message:
          "--basic-auth-stdin reads the password from standard input, which carries the client's answers in event mode. Nothing was changed.",
        hint: "Leave out --basic-auth-stdin to type the password in the client, or run `opscrew env set staging --basic-auth reviewer --basic-auth-stdin` in a terminal with the password piped in.",
      },
    ]);
    expect(await files(p.dir)).toEqual(before);
  });

  it("bug-report prepare --input - refuses before reading standard input, naming the terminal command", async () => {
    project = await tempProject();
    const { code, lines } = await runEvents(
      projectContext(project),
      [],
      "bug-report",
      "prepare",
      "--input",
      "-",
    );
    expect(code).toBe(1);
    expect(lines.slice(1)).toEqual([
      {
        type: "result",
        ok: false,
        exitCode: 1,
        code: "INTERACTIVE_REQUIRED",
        message:
          "`--input -` reads the draft from standard input, which carries the client's answers in event mode. Nothing was read or sent.",
        hint: "Write the draft JSON to a file and pass `--input <file>`, or run `opscrew bug-report prepare --input -` in a terminal with the draft piped in.",
      },
    ]);
  });
});
