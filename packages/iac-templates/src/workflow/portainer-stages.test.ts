// biome-ignore-all lint/suspicious/noTemplateCurlyInString: bash syntax, not JavaScript templates.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type DeployPlan, DeployPlanSchema } from "@opscrew/plan-schema";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parse } from "yaml";
import { testContext } from "../__fixtures__/plans";
import {
  fillPortainerStack,
  portainerImageVersion,
  renderPlaceholderStack,
} from "../portainer-target";
import { portainerTestPlan } from "../portainer-target/__fixtures__/plans";
import { renderSwarmStack } from "../swarm";
import { withOwnDatabase } from "./__fixtures__/own-database";
import { withBuild } from "./__fixtures__/plans";
import { renderWorkflow } from "./index";
import { PORTAINER_STAGE_MARK } from "./portainer-stages";

/*
 * Runs the deploy job of a Portainer Swarm in bash, step by step as GitHub does, with a real local
 * Git remote. `curl` stands for the site and Portainer: it answers from the file on the deploy
 * branch, as the stack's stamp would once Portainer deployed it.
 */

type Step = {
  id?: string;
  name?: string;
  if?: string;
  run?: string;
  env?: Record<string, string>;
};
type Stack = {
  services: Record<
    string,
    {
      image: string;
      environment?: Record<string, string>;
      deploy?: { labels?: Record<string, string> };
    }
  >;
  volumes?: Record<string, unknown>;
  configs?: Record<string, { name: string }>;
};

const ctx = testContext();
const V1 = `ghcr.io/acme/shop@sha256:${"a".repeat(64)}`;
const V2 = `ghcr.io/acme/shop@sha256:${"b".repeat(64)}`;
const V3 = `ghcr.io/acme/shop@sha256:${"c".repeat(64)}`;

function swarmPlan(
  o: Parameters<typeof portainerTestPlan>[0] = {},
  services: (plan: DeployPlan) => DeployPlan["services"] = (plan) =>
    plan.services.map((service) =>
      service.kind === "postgres" ? { ...service, options: { logins: "separate" } } : service,
    ),
): DeployPlan {
  const plan = portainerTestPlan({ postgres: true, web: { mode: "caddy" }, ...o });
  return DeployPlanSchema.parse({
    ...plan,
    target: { ...plan.target, swarm: true },
    deploy: { ...plan.deploy, snapshots: false },
    services: services(plan),
  });
}

const releasing = swarmPlan({ redeploy: "cloudflare", releaseCommand: "npm run migrate" });
const template = (plan: DeployPlan) =>
  renderSwarmStack(plan, ctx, { configs: "external", dataNodeId: "x7g2m9k4p1q8r5t3v6w0y2z4a" })
    .stack.content;
const deploySteps = (plan: DeployPlan) =>
  parse(renderWorkflow(plan, ctx).content).jobs.deploy.steps as Step[];

const FAKES = [
  'sleep() { echo x >> "$WORK/sleeps"; }',
  "curl() {",
  '  local url="${*: -1}" n file app version run',
  '  if [[ " $* " == *" -w %{http_code} "* ]]; then',
  '    n=$(( $(cat "$WORK/webhook-count" 2>/dev/null || echo 0) + 1 )); echo "$n" > "$WORK/webhook-count"',
  "    local codes=(${WEBHOOK_CODES:-204})",
  '    local code="${codes[$(( n <= ${#codes[@]} ? n - 1 : ${#codes[@]} - 1 ))]}"',
  '    if [[ "$code" == 2* ]]; then git ls-remote origin refs/heads/opscrew-deploy | cut -f 1 > "$WORK/taken"; fi',
  "    printf '%s' \"$code\"",
  "    return 0",
  "  fi",
  '  if [[ "$url" != */.well-known/opscrew-version ]]; then return 0; fi',
  '  if [[ -n "${UNREACHABLE:-}" ]]; then return 28; fi',
  "  git fetch -q origin +refs/heads/opscrew-deploy:refs/fake/deploy",
  // Behind a webhook the site is what the last call Portainer took deployed.
  "  local at=refs/fake/deploy",
  '  if [[ -f "$WORK/webhook-count" ]]; then at="$(cat "$WORK/taken" 2>/dev/null)" || return 22; fi',
  '  file="$(git show "$at:compose.yaml")"',
  "  app=\"$(sed -n '/^  app:$/,/^  [a-z]/p' <<< \"$file\" | grep -o 'sha256:[0-9a-f]\\{12\\}' | head -n 1)\"",
  '  version="${app#sha256:}"',
  '  if [[ -n "${HEALTH:-}" ]] && ! grep -q "^# A deploy in stages" <<< "$file"; then printf "failed %s %s\\n" "$HEALTH" "$version"; return 0; fi',
  "  run=\"$(grep -v '^#' <<< \"$file\" | sed -n 's/^ *OPSCREW_RUN: //p' | head -n 1)\"",
  // A stack without stages has a stamp that writes the version alone.
  '  if [[ -z "$run" ]]; then echo "$version"; return 0; fi',
  "  if grep -q '^ *OPSCREW_RELEASE: run$' <<< \"$file\"; then",
  '    printf \'%s\\n%s\\n\' "$version" "$run ${RELEASE:-released}"',
  "  else",
  '    printf \'%s\\n%s\\n\' "$version" "$run ${BEFORE:-ready}"',
  "  fi",
  "}",
].join("\n");

let work = "";
const at = (...parts: string[]) => join(work, ...parts).replaceAll("\\", "/");

function bashWorks(): boolean {
  const probe = spawnSync("bash", ["-c", "git --version >/dev/null && awk 'BEGIN{print \"ok\"}'"], {
    encoding: "utf8",
  });
  return probe.status === 0 && probe.stdout.trim() === "ok";
}

const gitEnv = () => ({
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: join(work, "gitconfig"),
  GIT_AUTHOR_NAME: "OpsCrew Test",
  GIT_AUTHOR_EMAIL: "test@example.invalid",
  GIT_COMMITTER_NAME: "OpsCrew Test",
  GIT_COMMITTER_EMAIL: "test@example.invalid",
});

function git(args: string[], input?: string): string {
  const result = spawnSync("git", args, {
    cwd: join(work, "repo"),
    env: { ...process.env, ...gitEnv() },
    encoding: "utf8",
    ...(input === undefined ? {} : { input }),
  });
  if (result.status !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr}`);
  return result.stdout.trim();
}

/** Every file the deploy branch held, the oldest first, each with its commit's subject. */
function history(): { subject: string; text: string; stack: Stack }[] {
  // From the remote itself: the job's own fetches are one commit deep.
  const remote = (...args: string[]) => git([`--git-dir=${at("origin.git")}`, ...args]);
  return remote("rev-list", "--reverse", "refs/heads/opscrew-deploy")
    .split("\n")
    .map((sha) => {
      const text = remote("show", `${sha}:compose.yaml`);
      return {
        subject: remote("log", "-1", "--format=%s", sha),
        text,
        stack: parse(text) as Stack,
      };
    });
}

/** A commit with `content` on the deploy branch, as provision's placeholder. */
function pushBranch(content: string): void {
  writeFileSync(join(work, "file.yaml"), content);
  const blob = git(["hash-object", "-w", join(work, "file.yaml")]);
  const tree = git(["mktree"], `100644 blob ${blob}\tcompose.yaml\n`);
  const commit = git(["commit-tree", tree, "-m", "provision"]);
  git(["push", "-q", "--force", "origin", `${commit}:refs/heads/opscrew-deploy`]);
}

const useTemplate = (content: string) =>
  writeFileSync(join(work, "repo", "opscrew", "runtime", "compose.yaml"), content);

let runs = 0;

/**
 * Runs the job as GitHub does: each step whose `if:` holds, with the outputs and outcomes of the
 * ones before; `failure()` once one failed. Answers what ran, all output, and the app's image that
 * ran before, which the clean-up job labels.
 */
function deploy(
  plan: DeployPlan,
  image: string,
  env: Record<string, string> = {},
): { failed: boolean; ran: string[]; output: string; previousImage: string | undefined } {
  runs += 1;
  for (const name of ["webhook-count", "sleeps"]) rmSync(join(work, name), { force: true });
  const state: Record<string, { outputs: Record<string, string>; outcome: string }> = {};
  let failed = false;
  let output = "";
  const ran: string[] = [];
  const evaluate = (expression: string) =>
    new Function("steps", "failure", "cancelled", "success", `return (${expression});`)(
      new Proxy(state, {
        get: (all, id: string) => {
          const step = all[id];
          return { outcome: step?.outcome ?? "skipped", outputs: { ...step?.outputs } };
        },
      }),
      () => failed,
      () => false,
      () => !failed,
    );
  for (const step of deploySteps(plan)) {
    if (step.run === undefined) continue;
    const condition = step.if ?? "success()";
    const holds = evaluate(condition) && (!failed || /failure\(\)/.test(condition));
    if (!holds) continue;
    const name = step.id ?? step.name ?? "";
    ran.push(name);
    rmSync(join(work, "output"), { force: true });
    const values = Object.fromEntries(
      Object.entries(step.env ?? {}).map(([key, value]) => [
        key,
        /^\$\{\{ steps\./.test(value) ? String(evaluate(value.slice(3, -2)) ?? "") : value,
      ]),
    );
    const result = spawnSync("bash", ["-e", "-c", `${FAKES}\n${step.run}`], {
      cwd: join(work, "repo"),
      env: {
        ...process.env,
        ...gitEnv(),
        ...values,
        WORK: at(),
        RUNNER_TEMP: at("runner"),
        GITHUB_OUTPUT: at("output"),
        GITHUB_STEP_SUMMARY: at("summary"),
        GITHUB_SHA: "0123456789abcdef0123456789abcdef01234567",
        GITHUB_RUN_ID: String(1000 + runs),
        GITHUB_RUN_ATTEMPT: "1",
        IMAGE: image,
        MODE: "deploy",
        ACCESS_CLIENT_ID_NEW: "",
        ...env,
      },
      encoding: "utf8",
    });
    output += `${result.stdout}${result.stderr}`;
    const file = join(work, "output");
    state[name] = {
      outcome: result.status === 0 ? "success" : "failure",
      outputs: Object.fromEntries(
        (existsSync(file) ? readFileSync(file, "utf8") : "")
          .split("\n")
          .filter((line) => line.includes("="))
          .map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)]),
      ),
    };
    failed ||= result.status !== 0;
  }
  return { failed, ran, output, previousImage: state.before?.outputs.previous_image };
}

const timeout = 120_000;
const images = (stack: Stack) =>
  Object.fromEntries(Object.entries(stack.services).map(([name, { image }]) => [name, image]));

describe.skipIf(!bashWorks())("a Portainer Swarm's deploy in stages (bash + git)", () => {
  beforeEach(() => {
    work = mkdtempSync(join(tmpdir(), "opscrew-portainer-stages-"));
    writeFileSync(join(work, "gitconfig"), "");
    mkdirSync(join(work, "runner"));
    const origin = join(work, "origin.git");
    spawnSync("git", ["init", "-q", "--bare", origin], { env: { ...process.env, ...gitEnv() } });
    mkdirSync(join(work, "repo"));
    git(["init", "-q", "-b", "main"]);
    mkdirSync(join(work, "repo", "opscrew", "runtime"), { recursive: true });
    useTemplate(template(releasing));
    git(["remote", "add", "origin", `file://${at("origin.git")}`]);
    pushBranch(renderPlaceholderStack(releasing).content);
  });
  afterEach(() => {
    rmSync(work, { recursive: true, force: true });
  });

  it(
    "first starts the data and its setup, then the release command, then the app",
    () => {
      const first = deploy(releasing, V1);
      expect(first.failed, first.output).toBe(false);
      const [, before, release, app, ...rest] = history();
      expect(rest).toEqual([]);
      // Before the first version the placeholder sleeps on; nothing of the app's image is there.
      expect(before?.text.startsWith(PORTAINER_STAGE_MARK)).toBe(true);
      expect(Object.keys(before?.stack.services ?? {})).toEqual(
        expect.arrayContaining(["app", "db", "db-init", "release", "stamp", "caddy"]),
      );
      expect(before?.text).not.toContain(`image: ${V1}`);
      expect(before?.stack.services.release?.environment?.OPSCREW_RELEASE).toBe("skip");
      // The release command, in the new image, with the owner's login, beside what was there.
      expect(release?.stack.services.release).toMatchObject({
        image: V1,
        environment: { OPSCREW_RELEASE: "run", OPSCREW_RUN: "1001-1" },
      });
      expect(release?.stack.services.release?.environment?.DATABASE_URL).toContain("app_owner");
      // It ends by itself after 20 minutes, also when nothing of the workflow is left to stop it.
      expect(JSON.stringify(release?.stack.services.release)).toContain("timeout -s KILL 1200");
      expect({ ...release?.stack.services, release: undefined }).toEqual({
        ...before?.stack.services,
        release: undefined,
      });
      // At rest: the template with the image, as every other deploy leaves it.
      expect(app?.text).toBe(fillPortainerStack(template(releasing), V1, "1001-1").trimEnd());
      expect(app?.stack.services.release?.environment?.OPSCREW_RELEASE).toBe("skip");
    },
    timeout,
  );

  it(
    "keeps the version that runs, with its own settings, until the release command is done",
    () => {
      expect(deploy(releasing, V1).failed).toBe(false);
      // The next plan: another database image, a new worker, and the app gets a variable less.
      const next = swarmPlan({ redeploy: "cloudflare", releaseCommand: "npm run migrate" });
      const changed = template(
        DeployPlanSchema.parse({
          ...next,
          processes: {
            ...next.processes,
            workers: [{ name: "mail", command: "node mail.js", count: 1, source: "user" }],
          },
        }),
      ).replace(/(image: postgres:\S+)/g, "$1-new");
      expect(changed).toContain("-new");
      useTemplate(changed);
      const one = history().at(-1);
      const second = deploy(releasing, V2);
      expect(second.failed, second.output).toBe(false);
      const [before, release, app] = history().slice(-3);
      for (const stage of [before, release]) {
        expect(stage?.stack.services.app).toEqual(one?.stack.services.app);
        expect(stage?.stack.services.caddy).toEqual(one?.stack.services.caddy);
        expect(stage?.stack.services.db?.image).toContain("-new");
        // What only the new version has waits for it.
        expect(stage?.stack.services).not.toHaveProperty("mail");
        // The stamp goes on with the version that runs.
        expect(stage?.stack.services.stamp?.environment).toEqual(
          one?.stack.services.stamp?.environment,
        );
      }
      expect(release?.stack.services.release?.image).toBe(V2);
      expect(images(app?.stack as Stack)).toMatchObject({ app: V2, mail: V2 });
      // Image retention keeps the image that ran before.
      expect(second.output).not.toContain("::error::");
    },
    timeout,
  );

  it(
    "starts no new version when the release command fails, and rests without it",
    () => {
      expect(deploy(releasing, V1).failed).toBe(false);
      const failed = deploy(releasing, V2, { RELEASE: "failed release 3" });
      expect(failed.failed).toBe(true);
      expect(failed.output).toContain(
        "::error::The release command (app.releaseCommand) failed (exit code 3), so the new version was not started.",
      );
      expect(failed.output).toContain("`opscrew logs --service release` shows its output");
      expect(failed.ran).not.toContain("write");
      expect(failed.previousImage).toBe(V1);
      const [before, release, rest] = history().slice(-3);
      expect(release?.stack.services.release?.environment?.OPSCREW_RELEASE).toBe("run");
      expect(rest?.text).toBe(before?.text);
      expect(rest?.stack.services.app?.image).toBe(V1);
      expect(rest?.stack.services.release?.environment).not.toHaveProperty("DATABASE_URL");
      expect(failed.output).not.toContain("by its limit");
      // The fixed version deploys on top of that, with a run of its own.
      const fixed = deploy(releasing, V2);
      expect(fixed.failed, fixed.output).toBe(false);
      // What ran is still the version before, though the branch rested in a stage of this one.
      expect(fixed.previousImage).toBe(V1);
      expect(history().at(-1)?.stack.services.app?.image).toBe(V2);
    },
    timeout,
  );

  it(
    "never names a version that didn't run as the one before, after a failed first deploy",
    () => {
      const first = deploy(releasing, V1, { RELEASE: "failed release 3" });
      expect(first.failed).toBe(true);
      expect(first.previousImage).toBe("");
      // The stage that is left names the version all the same: its stamp has it.
      expect(history().at(-1)?.text).toContain(V1);
      const second = deploy(releasing, V2);
      expect(second.failed, second.output).toBe(false);
      expect(second.previousImage).toBe("");
      expect(deploy(releasing, V3).previousImage).toBe(V2);
    },
    timeout,
  );

  it(
    "goes back without the release command that a cut run left on the branch",
    () => {
      expect(deploy(releasing, V1).failed).toBe(false);
      expect(deploy(releasing, V2, { RELEASE: "running" }).failed).toBe(true);
      // The runner is lost there: nothing puts the stack back to rest.
      const cut = history().at(-2);
      expect(cut?.stack.services.release).toMatchObject({
        image: V2,
        environment: { OPSCREW_RELEASE: "run" },
      });
      for (const [env, wrote] of [
        [{ BEFORE: "failed db-init 1" }, false],
        [{ HEALTH: "rollback_completed" }, true],
      ] as const) {
        pushBranch(`${cut?.text}\n`);
        const next = deploy(releasing, V3, env);
        expect(next.failed).toBe(true);
        expect(next.ran.includes("write")).toBe(wrote);
        expect(next.previousImage).toBe(V1);
        const back = history().at(-1);
        expect(back?.stack.services.app?.image).toBe(V1);
        expect(back?.stack.services.release?.image).not.toBe(V2);
        expect(back?.stack.services.release?.environment).toEqual({
          OPSCREW_RELEASE: "skip",
          OPSCREW_RUN: expect.any(String),
        });
        // Nothing else of the file changed.
        expect({ ...back?.stack.services, release: undefined }).toEqual({
          ...cut?.stack.services,
          release: undefined,
        });
      }
    },
    timeout,
  );

  it(
    "tells a site GitHub can't read from a stage that isn't deployed or isn't done",
    () => {
      const unread = deploy(releasing, V1, { UNREACHABLE: "yes" });
      expect(unread.failed).toBe(true);
      expect(unread.output).toContain("GitHub could not read https://");
      expect(unread.output).not.toContain("were not done");
      expect(unread.ran).not.toContain("release");
      expect(deploy(releasing, V1).failed).toBe(false);
      const refused = deploy(releasing, V2, { WEBHOOK_CODES: "409" });
      expect(refused.output).toContain("Portainer did not deploy this step within 20 minutes");
      const waiting = deploy(releasing, V2, { BEFORE: "waiting" });
      expect(waiting.output).toContain(
        "The data services and their one-time setups were not done after 20 minutes",
      );
    },
    timeout,
  );

  it(
    "says that it deploys in one step without a site to learn from",
    () => {
      const setups = swarmPlan({ web: { mode: "proxy", port: 8080 } });
      useTemplate(template(setups));
      const steps = deploy(setups, V1, { UNREACHABLE: "yes" });
      expect(steps.output).not.toContain("::notice::GitHub cannot reach the site at");
      const apart = deploy(setups, V2, { REACHABLE: "false" });
      expect(apart.failed, apart.output).toBe(false);
      expect(apart.output).toContain("::notice::GitHub cannot reach the site at");
      expect(apart.output).toContain(
        "the one-time setups (db-init) are done. It deploys in one step",
      );
      expect(apart.ran).not.toContain("ready");
    },
    timeout,
  );

  it(
    "stops a release command that doesn't end, and says so",
    () => {
      const late = deploy(releasing, V1, { RELEASE: "running" });
      expect(late.failed).toBe(true);
      expect(late.output).toContain("didn't finish within 20 minutes, so OpsCrew stops it");
      expect(history().at(-1)?.text).not.toContain("OPSCREW_RELEASE: run\n");
      // It waited 25 minutes: the 20, and what the image's pull takes.
      expect(readFileSync(join(work, "sleeps"), "utf8").trim().split("\n")).toHaveLength(150);
    },
    timeout,
  );

  it(
    "gives the release command the plan's own time, and waits as much longer (#664)",
    () => {
      const longer = DeployPlanSchema.parse({
        ...releasing,
        deploy: { ...releasing.deploy, releaseTimeoutMinutes: 60 },
      });
      useTemplate(template(longer));
      const late = deploy(longer, V1, { RELEASE: "running" });
      expect(late.output).toContain("didn't finish within 60 minutes, so OpsCrew stops it");
      expect(template(longer)).toContain("timeout -s KILL 3600");
      expect(readFileSync(join(work, "sleeps"), "utf8").trim().split("\n")).toHaveLength(390);
    },
    timeout,
  );

  it(
    "goes back to the version before when a setup fails, and names it",
    () => {
      expect(deploy(releasing, V1).failed).toBe(false);
      const one = history().at(-1);
      const failed = deploy(releasing, V2, { BEFORE: "failed db-init 1" });
      expect(failed.failed).toBe(true);
      expect(failed.output).toContain("::error::The one-time setup of db failed (exit code 1)");
      expect(failed.ran).not.toContain("release");
      expect(history().at(-1)?.text).toBe(one?.text);
      const paused = deploy(releasing, V2, { BEFORE: "failed db rollback_completed" });
      expect(paused.output).toContain("Docker Swarm could not update db");
    },
    timeout,
  );

  it(
    "deploys nothing for the version the branch holds, and a rollback without the release command",
    () => {
      expect(deploy(releasing, V1).failed).toBe(false);
      const commits = history().length;
      const again = deploy(releasing, V1);
      expect(again.failed, again.output).toBe(false);
      expect(again.output).toContain("already holds this version");
      expect(again.ran).not.toContain("release");
      expect(history()).toHaveLength(commits);
      const back = deploy(releasing, V2, { MODE: "rollback" });
      expect(back.failed, back.output).toBe(false);
      expect(history()).toHaveLength(commits + 1);
      expect(history().at(-1)?.text).toBe(
        fillPortainerStack(template(releasing), V2, `${1000 + runs}-1`).trimEnd(),
      );
    },
    timeout,
  );

  it(
    "asks a Portainer that still finishes a deploy again, and stops when Access refuses it",
    () => {
      const busy = deploy(releasing, V1, { WEBHOOK_CODES: "409 409 204 409 204 409 204" });
      expect(busy.failed, busy.output).toBe(false);
      expect(readFileSync(join(work, "webhook-count"), "utf8").trim()).toBe("7");
      const refused = deploy(releasing, V2, { WEBHOOK_CODES: "403" });
      expect(refused.failed).toBe(true);
      expect(refused.output).toContain("Cloudflare Access refused the deploy workflow's service");
    },
    timeout,
  );

  it(
    "waits for a setup alone too, and in the updater mode asks nobody",
    () => {
      const plan = swarmPlan({ redeploy: "updater" });
      useTemplate(template(plan));
      const run = deploy(plan, V1);
      expect(run.failed, run.output).toBe(false);
      expect(run.ran).toEqual(["before", "ready", "write", "health"]);
      expect(existsSync(join(work, "webhook-count"))).toBe(false);
      expect(history()).toHaveLength(3);
      expect(portainerImageVersion(V1)).toBe("a".repeat(12));
    },
    timeout,
  );
});

describe.skipIf(!bashWorks())("app.dependsOn on a Portainer Swarm (bash + git)", () => {
  const LABEL = "opscrew.companion.new";
  /** An app with its own database `pg`, or another name of it, that the release command needs. */
  const dependent = (name = "pg", releaseCommand: string | null = "npm run migrate") => {
    const base = portainerTestPlan({
      postgres: false,
      web: { mode: "caddy" },
      redeploy: "cloudflare",
      ...(releaseCommand === null ? {} : { releaseCommand }),
    });
    const own = withOwnDatabase(withBuild(base, "railpack"), {
      deploy: { snapshots: false },
      volumes: [
        { name: "pgdata", dir: "pgdata" },
        { name: "scratch", dir: "scratch" },
      ],
    });
    return DeployPlanSchema.parse({
      ...own,
      target: { ...own.target, swarm: true },
      app: { ...own.app, ...(releaseCommand === null ? {} : { dependsOn: [name] }) },
      companions: own.companions?.flatMap((companion) =>
        companion.name === "indexer"
          ? []
          : [companion.name === "pg" ? { ...companion, name } : companion],
      ),
    });
  };
  const plan = dependent();
  const use = (next: DeployPlan) => useTemplate(template(next));

  beforeEach(() => {
    work = mkdtempSync(join(tmpdir(), "opscrew-portainer-companions-"));
    writeFileSync(join(work, "gitconfig"), "");
    mkdirSync(join(work, "runner"));
    const origin = join(work, "origin.git");
    spawnSync("git", ["init", "-q", "--bare", origin], { env: { ...process.env, ...gitEnv() } });
    mkdirSync(join(work, "repo"));
    git(["init", "-q", "-b", "main"]);
    mkdirSync(join(work, "repo", "opscrew", "runtime"), { recursive: true });
    use(plan);
    git(["remote", "add", "origin", `file://${at("origin.git")}`]);
    pushBranch(renderPlaceholderStack(plan).content);
  });
  afterEach(() => {
    rmSync(work, { recursive: true, force: true });
  });

  it(
    "starts the companion before the command, and changes one a version uses only after it",
    () => {
      const first = deploy(plan, V1);
      expect(first.failed, first.output).toBe(false);
      const [, before, release, app] = history();
      const { pg } = app?.stack.services ?? {};
      expect(pg?.deploy).not.toHaveProperty("labels");
      for (const stage of [before, release]) {
        expect(stage?.stack.services.pg).toEqual({
          ...pg,
          deploy: { ...pg?.deploy, labels: { [LABEL]: "true" } },
        });
        expect(stage?.stack.services).toHaveProperty("companion_folders");
        // The release command doesn't need this one.
        expect(stage?.stack.services).not.toHaveProperty("idle");
      }
      expect(app?.text).not.toContain(LABEL);

      useTemplate(template(plan).replace(/(image: postgres:\S+)/g, "$1-new"));
      const second = deploy(plan, V2);
      expect(second.failed, second.output).toBe(false);
      const [next, running, done] = history().slice(-3);
      for (const stage of [next, running]) expect(stage?.stack.services.pg).toEqual(pg);
      expect(done?.stack.services.pg?.image).toContain("-new");
    },
    timeout,
  );

  it(
    "leaves it running when the command fails, says so, and gives it the next deploy's fix first",
    () => {
      const failed = deploy(plan, V1, { RELEASE: "failed release 3" });
      expect(failed.output).toContain(
        "The companions it needs (pg) go on running, also after a first deploy, and the next deploy uses them.",
      );
      const rest = history().at(-1);
      expect(rest?.stack.services.pg?.deploy?.labels).toEqual({ [LABEL]: "true" });
      // No finished deploy ever used it.
      useTemplate(template(plan).replace(/(image: postgres:\S+)/g, "$1-new"));
      const fixed = deploy(plan, V2);
      expect(fixed.failed, fixed.output).toBe(false);
      const before = history().at(-3);
      expect(before?.stack.services.pg?.image).toContain("-new");
      expect(before?.stack.services.pg?.deploy?.labels).toEqual({ [LABEL]: "true" });
      expect(history().at(-1)?.text).not.toContain(LABEL);
    },
    timeout,
  );

  it(
    "stops before the command and names the companion that isn't up in time",
    () => {
      const late = deploy(plan, V1, { BEFORE: "waiting pg" });
      expect(late.failed).toBe(true);
      expect(late.output).toContain(
        "The data services, their one-time setups and the companions app.dependsOn names (pg) were not done after 25 minutes (still waiting for pg), so the new version was not started.",
      );
      expect(late.ran).not.toContain("release");
    },
    timeout,
  );

  it(
    "takes no container of the app for a companion after the repository got another name",
    () => {
      expect(deploy(plan, V1).failed).toBe(false);
      const old = (history().at(-1)?.text ?? "").replaceAll(
        "ghcr.io/acme/shop@",
        "ghcr.io/acme/old@",
      );
      expect(old).toContain(V1.replace("shop@", "old@"));
      // In stages, and in the one step of a deploy without a release command.
      for (const next of [plan, dependent("pg", null)]) {
        pushBranch(`${old}\n`);
        use(next);
        const run = deploy(next, V2);
        expect(run.failed, run.output).toBe(false);
        expect(history().at(-1)?.stack.services.app?.image).toBe(V2);
      }
      // A companion under a new name is still one.
      pushBranch(`${old}\n`);
      use(dependent("store"));
      expect(deploy(dependent("store"), V2).output).toContain("where pg of the version before");
    },
    timeout,
  );

  it(
    "refuses one under a new name while the old one still writes to its folder",
    () => {
      expect(deploy(plan, V1).failed).toBe(false);
      const commits = history().length;
      const plain = dependent("store", null);
      expect(deploySteps(plain).some(({ id }) => id === "before")).toBe(false);
      // In stages, and in the one step of a deploy without a release command.
      for (const renamed of [dependent("store"), plain]) {
        use(renamed);
        const refused = deploy(renamed, V2);
        expect(refused.failed, refused.output).toBe(true);
        expect(refused.output).toContain(
          "::error::The companion store writes to the folder pgdata, where pg of the version before still runs.",
        );
        expect(history()).toHaveLength(commits);
      }
      // In two deploys, as the message says.
      const without = DeployPlanSchema.parse({
        ...plain,
        companions: plain.companions?.filter(({ name }) => name !== "store"),
      });
      use(without);
      const first = deploy(without, V2);
      expect(first.failed, first.output).toBe(false);
      use(dependent("store"));
      const second = deploy(dependent("store"), V3);
      expect(second.failed, second.output).toBe(false);
      expect(history().at(-1)?.stack.services).toHaveProperty("store");
    },
    timeout,
  );
});

describe("which deploys have stages", () => {
  const ids = (plan: DeployPlan) => deploySteps(plan).flatMap(({ id }) => id ?? []);

  it("is a Swarm with a one-time setup or a release command, and no other", () => {
    expect(ids(releasing)).toEqual(
      expect.arrayContaining(["before", "ready", "release", "released", "write"]),
    );
    const plain = swarmPlan({ redeploy: "cloudflare" }, (plan) => plan.services);
    expect(ids(plain)).toEqual(["write", "redeploy", "health"]);
    const standalone = portainerTestPlan({ redeploy: "cloudflare", releaseCommand: "x" });
    expect(ids(standalone)).toEqual(["write", "redeploy", "health"]);
  });

  it("deploys nothing with a release command when GitHub can't reach the site", () => {
    const proxied = swarmPlan({ web: { mode: "proxy", port: 8080 }, releaseCommand: "x" });
    const before = deploySteps(proxied).find(({ id }) => id === "before");
    expect(before?.env?.REACHABLE).toBe("${{ steps.probe.outputs.reachable }}");
    expect(before?.run).toContain("GitHub cannot reach the site at");
  });
});
