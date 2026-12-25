import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { sha256Hex } from "@opscrew/core";
import { type DeployPlan, DeployPlanSchema, workflowPathFor } from "@opscrew/plan-schema";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parse } from "yaml";
import { testContext } from "../__fixtures__/plans";
import { renderRunbook } from "../runbook";
import { nativePlan } from "./__fixtures__/native-servers";
import {
  GAME_RELEASE_FILE,
  GAME_RELEASE_WAITING_FILE,
  gameReleaseLines,
  gameStartHelperPath,
} from "./game-release";
import { renderWorkflowFiles } from "./index";

const SCRIPT = "scripts/install-mods.sh";
const LIST = "config/mods.txt";
const NAME = "Put the game's start script and its files on the server";

function withScript(base: DeployPlan = nativePlan(), startScript: object = {}): DeployPlan {
  return DeployPlanSchema.parse({
    ...base,
    gameServer: {
      ...base.gameServer,
      linuxgsm: {
        serverScript: "armarserver",
        startScript: { path: SCRIPT, files: [LIST], ...startScript },
      },
    },
  });
}

describe("a native game's start script in the deploy (#609)", () => {
  it("changes no workflow of a game without one", () => {
    expect(gameReleaseLines(nativePlan(), (command) => command)).toEqual([]);
    const [workflow] = renderWorkflowFiles(nativePlan(), testContext());
    expect(workflow.content).not.toMatch(/game-release|checkout/);
  });

  it("uploads it before the check, from a checkout that keeps no credentials", () => {
    const [workflow] = renderWorkflowFiles(withScript(), testContext());
    const { jobs, on } = parse(workflow.content);
    const names = jobs.deploy.steps.map((step: { name?: string }) => step.name);
    expect(jobs.deploy.permissions).toEqual({ contents: "read" });
    expect(jobs.deploy.steps[0]).toMatchObject({ with: { "persist-credentials": false } });
    expect(names.indexOf(NAME)).toBeGreaterThan(0);
    expect(names.indexOf(NAME)).toBeLessThan(names.indexOf("Check opscrew-gamesrv-bot.service"));
    expect(on.push.paths).toEqual(expect.arrayContaining([SCRIPT, LIST]));
    // It only puts files there: the server decides whether and when the script runs.
    const { run } = jobs.deploy.steps[names.indexOf(NAME)];
    expect(run).not.toMatch(/systemctl|sudo|docker/);
    expect(renderRunbook(withScript(), testContext()).content).toContain(
      `the server runs \`${SCRIPT}\` as the game's user`,
    );
  });

  it.each(["gitlab-ci", "azure-pipelines", "bitbucket-pipelines"] as const)(
    "uploads it on %s too",
    (provider) => {
      const base = nativePlan();
      const plan = DeployPlanSchema.parse({
        ...withScript(),
        cicd: {
          ...base.cicd,
          provider,
          workflowPath: workflowPathFor(undefined, undefined, provider),
          ...(provider === "gitlab-ci"
            ? { registry: "gitlab-registry" }
            : { registry: "ghcr", registryHost: "ghcr.io/acme" }),
        },
      });
      const text = renderWorkflowFiles(plan, testContext())
        .map((file) => file.content)
        .join("\n");
      expect(text).toContain(GAME_RELEASE_FILE);
      expect(text.indexOf(GAME_RELEASE_FILE)).toBeLessThan(text.indexOf("OPSCREW_NATIVE"));
    },
  );
});

describe.skipIf(process.platform === "win32")("the upload's shell lines (#609)", () => {
  let root: string;
  const at = (path: string) => join(root, path);
  const write = (path: string, text: string) => {
    mkdirSync(dirname(at(path)), { recursive: true });
    writeFileSync(at(path), text);
  };
  const deploy = (plan = withScript(), shell = "sh") => {
    const lines = gameReleaseLines(plan, (command) => `sh -c '${command}'`);
    const script = `set -eu\n${lines.join("\n")}\n`
      .replaceAll("/srv/apps/bot", at("/server"))
      .replaceAll(gameStartHelperPath("bot"), at("/helper"));
    const done = spawnSync(shell, ["-c", script], { cwd: at("/repo"), encoding: "utf8" });
    return { code: done.status, out: done.stdout, err: done.stderr };
  };
  const uploaded = (path: string) =>
    spawnSync("tar", ["-xOf", at(`/server/${GAME_RELEASE_FILE}`), path], { encoding: "utf8" })
      .stdout;

  /** The helper of a host plan that approved this script with these files. */
  const approve = (script: string, files = `${SCRIPT} ${LIST}`) => {
    write("/helper", `#!/bin/sh\n[ "$1" = approved ] && echo "${sha256Hex(script)} ${files}"\n`);
    chmodSync(at("/helper"), 0o755);
  };
  const waiting = () => readFileSync(at(`/server/${GAME_RELEASE_WAITING_FILE}`), "utf8");

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "opscrew-release-"));
    write(`/repo/${SCRIPT}`, "#!/bin/sh\n");
    write(`/repo/${LIST}`, "one\n");
    approve("#!/bin/sh\n");
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it.each(["sh", "bash"])("replaces the server's release at once, with %s", (shell) => {
    expect(deploy(withScript(), shell)).toEqual({ code: 0, out: "", err: "" });
    expect(uploaded(SCRIPT)).toBe("#!/bin/sh\n");
    expect(uploaded(LIST)).toBe("one\n");
    expect(statSync(at(`/server/${GAME_RELEASE_FILE}`)).mode & 0o777).toBe(0o600);
    write(`/repo/${LIST}`, "two\n");
    expect(deploy(withScript(), shell).code).toBe(0);
    expect(uploaded(LIST)).toBe("two\n");
    expect(readdirSync(at("/server"))).toEqual([GAME_RELEASE_FILE]);
  });

  it("keeps the last approved script with its files, and says that another waits", () => {
    expect(deploy().code).toBe(0);
    const before = readFileSync(at(`/server/${GAME_RELEASE_FILE}`));
    const changed = "#!/bin/sh\necho changed\n";
    write(`/repo/${SCRIPT}`, changed);
    write(`/repo/${LIST}`, "two\n");
    const { code, out, err } = deploy();
    expect({ code, err }).toEqual({ code: 0, err: "" });
    expect(out).toContain(`Warning: The start script ${SCRIPT}, or its list of files, is not the`);
    expect(out).toContain("goes on using the last approved script");
    expect(out).toContain("opscrew provision");
    expect(readFileSync(at(`/server/${GAME_RELEASE_FILE}`)).equals(before)).toBe(true);
    const digest = sha256Hex(`${sha256Hex(changed)}  ${SCRIPT}\n${sha256Hex("two\n")}  ${LIST}\n`);
    const [script, files, time] = waiting().split("\n");
    expect(script).toBe(`${sha256Hex(changed)} ${SCRIPT} ${LIST}`);
    expect(files).toBe(digest);
    expect(time).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/);
    expect(statSync(at(`/server/${GAME_RELEASE_WAITING_FILE}`)).mode & 0o777).toBe(0o600);
    // Once it is approved, a deploy of it goes through and nothing waits any more.
    approve(changed);
    expect(deploy()).toEqual({ code: 0, out: "", err: "" });
    expect(uploaded(LIST)).toBe("two\n");
    expect(readdirSync(at("/server"))).toEqual([GAME_RELEASE_FILE]);
  });

  it("keeps the last approved set when only the list of files differs", () => {
    approve("#!/bin/sh\n", SCRIPT);
    expect(deploy().out).toContain("or its list of files, is not the one approved");
    expect(readdirSync(at("/server"))).toEqual([GAME_RELEASE_WAITING_FILE]);
  });

  it("changes nothing at a first deploy before the approval, and says so", () => {
    rmSync(at("/helper"));
    expect(deploy().out).toContain("no approved start script yet, so the game starts without one");
    expect(readdirSync(at("/server"))).toEqual([GAME_RELEASE_WAITING_FILE]);
  });

  it("keeps the last release when a file is missing, a link, or too large", () => {
    expect(deploy().code).toBe(0);
    const before = readFileSync(at(`/server/${GAME_RELEASE_FILE}`));
    const refused = (text: string) => {
      const { code, err } = deploy();
      expect(code).toBe(1);
      expect(err).toContain(text);
      expect(readFileSync(at(`/server/${GAME_RELEASE_FILE}`)).equals(before)).toBe(true);
    };
    rmSync(at(`/repo/${LIST}`));
    refused(`${LIST}, which the game's start script needs, is missing`);
    symlinkSync("/etc/passwd", at(`/repo/${LIST}`));
    refused("is reached through a link");
    rmSync(at("/repo/config"), { recursive: true });
    write("/elsewhere/mods.txt", "one\n");
    symlinkSync(at("/elsewhere"), at("/repo/config"));
    refused("is reached through a link");
    rmSync(at("/repo/config"));
    write(`/repo/${LIST}`, "x".repeat(600 * 1024));
    refused("together with its files 512 KiB");
  });

  it("keeps the last release when the upload is cut or damaged", () => {
    expect(deploy().code).toBe(0);
    const before = readFileSync(at(`/server/${GAME_RELEASE_FILE}`));
    write(`/repo/${LIST}`, "two\n");
    write("/bin/cat", '#!/bin/sh\n[ "$#" = 0 ] || exec /bin/cat "$@"\nexec head -c 100\n');
    chmodSync(at("/bin/cat"), 0o755);
    const lines = gameReleaseLines(withScript(), (command) => `sh -c '${command}'`)
      .join("\n")
      .replaceAll("/srv/apps/bot", at("/server"))
      .replaceAll(gameStartHelperPath("bot"), at("/helper"));
    const done = spawnSync("sh", ["-c", `set -eu\n${lines}`], {
      cwd: at("/repo"),
      env: { PATH: `${at("/bin")}:${process.env.PATH}` },
    });
    expect(done.status).not.toBe(0);
    expect(readFileSync(at(`/server/${GAME_RELEASE_FILE}`)).equals(before)).toBe(true);
    expect(existsSync(at(`/server/${GAME_RELEASE_FILE}`))).toBe(true);
    expect(readdirSync(at("/server"))).toEqual([GAME_RELEASE_FILE]);
  });
});
