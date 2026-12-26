// biome-ignore-all lint/suspicious/noTemplateCurlyInString: GitHub's and bash's syntax, not JavaScript templates.
/**
 * A deploy in stages to a Swarm in Portainer (#619), on a real, throwaway Swarm of two nodes
 * (`swarmNodes`): the deploy job's own steps run in bash as GitHub runs them, with a local Git
 * remote. Only Portainer is played: its webhook refuses the first call for each commit (409, as
 * Portainer does while it finishes the deploy before) and then deploys the branch's file with
 * `docker stack deploy --prune`. The database, the setups, the release command, `swarm-status`, `stamp` and
 * the Caddy that serves its state are real.
 *
 * Gated: OPSCREW_DOCKER_TESTS=1 with a running Docker daemon that runs privileged containers.
 */
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import {
  PORTAINER_STACK_VARIABLES,
  PORTAINER_STAGE_MARK,
  portainerSecretVariables,
  renderPlaceholderStack,
  renderWorkflow,
} from "@opscrew/iac-templates";
import { DeployPlanSchema } from "@opscrew/plan-schema";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { parse } from "yaml";
import { swarmPlan } from "../portainer/__fixtures__/swarm";
import {
  portainerSwarmStack,
  swarmConfigContents,
  swarmEnvKeys,
  swarmStackEnv,
} from "../portainer/swarm";
import {
  COMPANION,
  COMPANIONS,
  MINUTES,
  RELEASE,
  type SwarmNodes,
  swarmNodes,
  until,
} from "./__fixtures__/swarm-nodes";

const SKIP =
  process.env.OPSCREW_DOCKER_TESTS !== "1" ? "set OPSCREW_DOCKER_TESTS=1 to run it" : undefined;
if (SKIP !== undefined) console.warn(`Skipping a Portainer Swarm's release command: ${SKIP}.`);

const STACK = "opscrew-shop";
const PORT = 80;

/** `curl` as the job's steps use it: Portainer's webhook, the state's file and the health route. */
const FAKES = [
  "curl() {",
  '  local url="${*: -1}" sha',
  '  if [[ " $* " == *" -w %{http_code} "* ]]; then',
  "    git fetch -q origin +refs/heads/opscrew-deploy:refs/fake/deploy",
  '    sha="$(git rev-parse refs/fake/deploy)"',
  '    if [[ ! -f "$WORK/asked-$sha" ]]; then touch "$WORK/asked-$sha"; printf 409; return 0; fi',
  '    if git show "$sha:compose.yaml" | docker exec --interactive "$MANAGER" sh -c "set -a; . /srv/stack.env; docker stack deploy --detach=true --prune --with-registry-auth --resolve-image always -c - $STACK" >&2; then printf 204; else printf 500; fi',
  "    return 0",
  "  fi",
  // The user's proxy answers GitHub also while nothing runs behind it.
  '  if [[ " $* " == *" -sS "* ]]; then return 0; fi',
  `  docker exec "$MANAGER" wget -qO- -T 10 "http://127.0.0.1:${PORT}/\${url#https://*/}"`,
  "}",
].join("\n");

interface Step {
  id?: string;
  name?: string;
  if?: string;
  run?: string;
  env?: Record<string, string>;
}

describe.skipIf(SKIP !== undefined)("a deploy in stages to a Swarm in Portainer", () => {
  const base = swarmPlan({ web: { mode: "proxy", port: PORT }, redeploy: "cloudflare" });
  const plan = DeployPlanSchema.parse({
    ...base,
    app: { ...base.app, releaseCommand: RELEASE, dependsOn: [COMPANION] },
    companions: COMPANIONS,
    services: base.services.map((service) =>
      service.kind === "postgres" ? { ...service, options: { logins: "separate" } } : service,
    ),
  });
  let nodes: SwarmNodes;
  let work = "";
  let runs = 0;
  let env: Record<string, string> = {};

  const at = (...parts: string[]) => join(work, ...parts);
  const environment = () => ({
    ...process.env,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: at("gitconfig"),
    GIT_AUTHOR_NAME: "OpsCrew Test",
    GIT_AUTHOR_EMAIL: "test@example.invalid",
    GIT_COMMITTER_NAME: "OpsCrew Test",
    GIT_COMMITTER_EMAIL: "test@example.invalid",
  });
  const git = (args: string[], input = "") => {
    const run = spawnSync("git", args, {
      cwd: at("repo"),
      env: environment(),
      encoding: "utf8",
      input,
    });
    if (run.status !== 0) throw new Error(`git ${args[0]}: ${run.stderr}`);
    return run.stdout.trim();
  };

  /** Runs the deploy job for `image`, step by step, and answers how it went. */
  function deploy(image: string, mode = "deploy"): { failed: boolean; output: string } {
    runs += 1;
    const { steps } = parse(
      renderWorkflow(plan, {
        opscrewVersion: "0.0.0-test",
        github: { owner: "acme", repo: "shop" },
        deploySshPublicKey: "",
      }).content,
    ).jobs.deploy as { steps: Step[] };
    const state: Record<string, { outcome: string; outputs: Record<string, string> }> = {};
    let failed = false;
    let output = "";
    const evaluate = (expression: string) =>
      new Function("steps", "failure", "cancelled", "success", `return (${expression});`)(
        new Proxy(state, {
          get: (all, id: string) => all[id] ?? { outcome: "skipped", outputs: {} },
        }),
        () => failed,
        () => false,
        () => !failed,
      );
    for (const step of steps) {
      const condition = step.if ?? "success()";
      if (step.run === undefined || (failed && !condition.includes("failure()"))) continue;
      if (!evaluate(condition)) continue;
      rmSync(at("output"), { force: true });
      const values = Object.entries(step.env ?? {}).map(([key, value]) => [
        key,
        /^\$\{\{ steps\./.test(value) ? String(evaluate(value.slice(3, -2)) ?? "") : value,
      ]);
      const run = spawnSync("bash", ["-e", "-c", `${FAKES}\n${step.run}`], {
        cwd: at("repo"),
        encoding: "utf8",
        timeout: 30 * MINUTES,
        env: {
          ...environment(),
          ...Object.fromEntries(values),
          WORK: work,
          MANAGER: nodes.managerName,
          STACK,
          RUNNER_TEMP: at("runner"),
          GITHUB_OUTPUT: at("output"),
          GITHUB_STEP_SUMMARY: at("summary"),
          GITHUB_SHA: "0".repeat(40),
          GITHUB_RUN_ID: String(1000 + runs),
          GITHUB_RUN_ATTEMPT: "1",
          IMAGE: image,
          MODE: mode,
          ACCESS_CLIENT_ID_NEW: "",
        },
      });
      output += `${run.stdout}${run.stderr}`;
      failed ||= run.status !== 0;
      const lines = existsSync(at("output")) ? readFileSync(at("output"), "utf8").split("\n") : [];
      state[step.id ?? step.name ?? ""] = {
        outcome: run.status === 0 ? "success" : "failure",
        outputs: Object.fromEntries(
          lines
            .filter((line) => line.includes("="))
            .map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)]),
        ),
      };
    }
    return { failed, output };
  }

  const starts = () => nodes.query(STACK, "select kind, version, login from starts order by at");
  const appTasks = () => nodes.onManager("service", "ps", "--quiet", `${STACK}_app`);
  /** Every task the companion ever had, of which its first deploy makes one. */
  const companionTasks = () => nodes.onManager("service", "ps", "--quiet", `${STACK}_${COMPANION}`);
  const branchFile = () => {
    git(["fetch", "-q", "origin", "+refs/heads/opscrew-deploy:refs/test/deploy"]);
    return git(["show", "refs/test/deploy:compose.yaml"]);
  };
  const version = () =>
    spawnSync(
      "docker",
      [
        ...["exec", nodes.managerName, "wget", "-qO-", "-T", "5"],
        `http://127.0.0.1:${PORT}/.well-known/opscrew-version`,
      ],
      { encoding: "utf8" },
    ).stdout.trim();

  beforeAll(async () => {
    nodes = await swarmNodes();
    nodes.login();
    const node = nodes.onManager("info", "--format", "{{.Swarm.NodeID}}");
    const rendered = portainerSwarmStack(plan, {}, node);
    const secrets = new Map(
      portainerSecretVariables(plan).map(({ variable }) => [
        variable,
        randomBytes(16).toString("hex"),
      ]),
    );
    const app = Object.fromEntries(
      swarmEnvKeys(rendered).map((key) => [key, randomBytes(16).toString("hex")]),
    );
    // As `provision` sends it: the app's own login, which can't change the tables.
    app.DATABASE_URL = `postgresql://app_runtime:${secrets.get("OPSCREW_SVC_DB_RUNTIME_PASSWORD")}@db:5432/app`;
    env = swarmStackEnv(rendered, {
      app,
      appNames: plan.app.env.map(({ name }) => name),
      opscrew: {
        [PORTAINER_STACK_VARIABLES.dbUser]: "app",
        [PORTAINER_STACK_VARIABLES.dbName]: "app",
        [PORTAINER_STACK_VARIABLES.dbPassword]: randomBytes(16).toString("hex"),
        ...Object.fromEntries(secrets),
      },
    });
    const put = async (command: string, input: string) => {
      const { exitCode, stderr } = await nodes.manager.run(command, { input });
      if (exitCode !== 0) throw new Error(stderr);
    };
    await put(
      "cat > /srv/stack.env",
      Object.entries(env)
        .map(([key, value]) => `${key}='${value}'\n`)
        .join(""),
    );
    for (const [name, content] of Object.entries(swarmConfigContents(rendered))) {
      await put(`docker config create --label opscrew.app=shop ${name} -`, content);
    }

    work = mkdtempSync(join(tmpdir(), "opscrew-portainer-release-"));
    writeFileSync(at("gitconfig"), "");
    mkdirSync(at("runner"));
    mkdirSync(at("repo", "opscrew", "runtime"), { recursive: true });
    spawnSync("git", ["init", "-q", "--bare", at("origin.git")], { env: environment() });
    git(["init", "-q", "-b", "main"]);
    git(["remote", "add", "origin", `file://${at("origin.git")}`]);
    writeFileSync(at("repo", "opscrew", "runtime", "compose.yaml"), rendered.stack.content);
    // Provision's placeholder on the deploy branch.
    const blob = git(["hash-object", "-w", "--stdin"], renderPlaceholderStack(plan).content);
    const tree = git(["mktree"], `100644 blob ${blob}\tcompose.yaml\n`);
    git([
      "push",
      "-q",
      "origin",
      `${git(["commit-tree", tree, "-m", "provision"])}:refs/heads/opscrew-deploy`,
    ]);
  }, 15 * MINUTES);
  afterAll(async () => {
    if (work !== "") rmSync(work, { recursive: true, force: true });
    await nodes?.remove();
  }, 5 * MINUTES);

  /** The first version's image, which the rollback asks for again: nothing is built then. */
  let v1 = "";
  it("runs the setup and the release command before the app's first start", {
    timeout: 45 * MINUTES,
  }, () => {
    v1 = nodes.build("v1");
    const first = deploy(v1);
    expect(first.failed, first.output).toBe(false);
    expect(starts().split("\n").slice(0, 2)).toEqual([
      "release|v1|app_owner",
      "web|v1|app_runtime",
    ]);
    expect(nodes.site()).toBe("v1");
    // The companion ran before the command, which asked for its port. That a version uses it now
    // restarted nothing.
    expect(companionTasks()).toMatch(/^\w+$/);
    expect(branchFile()).not.toContain("opscrew.companion.new");
  });

  it("serves the old version until the next one's release command is done", {
    timeout: 45 * MINUTES,
  }, () => {
    const companion = companionTasks();
    const next = deploy(nodes.build("v2"));
    expect(next.failed, next.output).toBe(false);
    expect(companionTasks()).toBe(companion);
    const lines = starts().split("\n");
    expect(lines.indexOf("release|v2|app_owner")).toBeGreaterThan(0);
    expect(lines.indexOf("release|v2|app_owner")).toBeLessThan(lines.indexOf("web|v2|app_runtime"));
    expect(nodes.site()).toBe("v2");
  });

  it("starts no new version when the release command fails, and tells nobody the password", {
    timeout: 45 * MINUTES,
  }, async () => {
    const before = appTasks();
    const failed = deploy(nodes.build("bad-release"));
    expect(failed.failed).toBe(true);
    expect(failed.output).toContain(
      "The release command (app.releaseCommand) failed (exit code 3)",
    );
    expect(nodes.site()).toBe("v2");
    expect(appTasks()).toBe(before);
    expect(starts()).not.toContain("web|bad-release");
    expect(branchFile().startsWith(PORTAINER_STAGE_MARK)).toBe(true);
    await until("the idle release", () =>
      nodes
        .onManager("service", "inspect", `${STACK}_release`)
        .split('"PreviousSpec"')[0]
        ?.includes("OPSCREW_RELEASE=skip")
        ? true
        : undefined,
    );
    // What the stamp says and writes holds no value of the stack.
    await sleep(15_000);
    const said = [
      version(),
      nodes.onManager("service", "logs", "--raw", `${STACK}_stamp`),
      nodes.onManager("service", "logs", "--raw", `${STACK}_swarm-status`),
      failed.output,
    ].join("\n");
    for (const value of Object.values(env).filter((text) => text.length >= 32)) {
      expect(said.includes(value)).toBe(false);
    }
  });

  it("goes back to an earlier version without a release command", { timeout: 45 * MINUTES }, () => {
    const releases = () =>
      starts()
        .split("\n")
        .filter((line) => line.startsWith("release|")).length;
    const before = releases();
    const back = deploy(v1, "rollback");
    expect(back.failed, back.output).toBe(false);
    expect(nodes.site()).toBe("v1");
    expect(releases()).toBe(before);
  });
});
