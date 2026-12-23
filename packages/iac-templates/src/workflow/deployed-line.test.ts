// biome-ignore-all lint/suspicious/noTemplateCurlyInString: shell and GitHub Actions syntax, not JavaScript templates.
// #509: each deploy says in one fixed line which image it put live, on every Git host.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type DeployPlan, DeployPlanSchema } from "@opscrew/plan-schema";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parse } from "yaml";
import { noWebProcessPlan, testContext, testPlan } from "../__fixtures__/plans";
import { portainerTestPlan } from "../portainer-target/__fixtures__/plans";
import { cloudflarePlan, pagesPlan } from "../serverless/__fixtures__/plans";
import { workflowWithScripts } from "./__fixtures__/deploy-scripts";
import { inEnvironment, localhostPlan, serverPlan } from "./__fixtures__/plans";
import { fakeBin, runSh, shWorks } from "./__fixtures__/sh";
import { renderWorkflowFiles } from "./index";
import {
  MOVE_COPIED_NOTICE,
  MOVE_COPIED_NOTICE_NO_WEB,
  MOVE_WAITING_NOTICE,
  switchCommands,
} from "./switch";

const COMMIT = "c0ffee".repeat(7).slice(0, 40);
const DIGEST = `sha256:${"ab12".repeat(16)}`;
const IMAGE = `ghcr.io/acme/shop@${DIGEST}`;
const HASH = "ab".repeat(32);

type Step = { id?: string; name?: string; if?: string; run?: string };
type Job = { name?: string; steps: Step[] };

const jobs = (plan: DeployPlan, ctx = testContext()) =>
  (parse(workflowWithScripts(plan, ctx).content) as { jobs: Record<string, Job> }).jobs;
const deploy = (plan: DeployPlan, ctx = testContext()) => jobs(plan, ctx).deploy?.steps ?? [];
const SAY = "Say what was deployed";

const onCi = (plan: DeployPlan, cicd: Record<string, unknown>): DeployPlan =>
  DeployPlanSchema.parse({ ...plan, cicd: { ...plan.cicd, workflowPath: undefined, ...cicd } });
const FORGEJO = { provider: "forgejo-actions", registry: "forgejo-registry" };
const GITEA = { provider: "gitea-actions", registry: "gitea-registry" };
const PIPELINES = [
  ["GitLab", { provider: "gitlab-ci", registry: "gitlab-registry" }],
  [
    "Azure DevOps",
    { provider: "azure-pipelines", registry: "acr", registryHost: "acmeshop.azurecr.io" },
  ],
  ["Bitbucket", { provider: "bitbucket-pipelines", registry: "bitbucket-packages" }],
] as const;
const pipelineCtx = () => ({
  ...testContext({ github: { owner: "acme/Shop", repo: "Web" } }),
  pinnedTarget: { host: "203.0.113.7", knownHosts: "203.0.113.7 ssh-ed25519 AAAA" },
});
const pipeline = (plan: DeployPlan) => renderWorkflowFiles(plan, pipelineCtx())[0].content;

/** Every script of a rendered pipeline, a job's entries joined. */
function scripts(node: unknown): string[] {
  if (Array.isArray(node)) return node.flatMap(scripts);
  if (node === null || typeof node !== "object") return [];
  return Object.entries(node).flatMap(([key, value]) =>
    key === "script" ? [Array.isArray(value) ? value.join("\n") : String(value)] : scripts(value),
  );
}

/** The app with a web copy on the server web-2. */
function copiesPlan(): DeployPlan {
  const base = testPlan({ domain: "shop.example.com" });
  const key = (n: number) => `${String(n).repeat(42)}A=`;
  return DeployPlanSchema.parse({
    ...base,
    app: { ...base.app, servers: ["web-2"] },
    servers: [
      {
        name: "web-2",
        target: {
          provider: "hetzner",
          mode: "vps-compose",
          location: "fsn1",
          serverType: "cx22",
          backups: false,
        },
      },
    ],
    network: {
      range: "10.200.0.0/24",
      members: [
        { name: "app", address: "10.200.0.1", port: 51820, publicKey: key(1) },
        { name: "web-2", address: "10.200.0.2", port: 51820, publicKey: key(2) },
      ],
    },
  });
}

const gamePlan = () => {
  const base = noWebProcessPlan();
  return DeployPlanSchema.parse({
    ...base,
    deploy: { ...base.deploy, strategy: "recreate" },
    gameServer: { runtime: "docker" },
  });
};

let work = "";
beforeEach(() => {
  work = mkdtempSync(join(tmpdir(), "opscrew-deployed-")).replaceAll("\\", "/");
});
afterEach(() => rmSync(work, { recursive: true, force: true }));

const deployedLines = (text: string) =>
  text.split(/\r?\n/).filter((line) => line.startsWith("opscrew-deployed: "));
const summary = () =>
  deployedLines(existsSync(`${work}/summary`) ? readFileSync(`${work}/summary`, "utf8") : "");

/** Runs a job step's script with the fakes of `$WORK/bin`. */
function bash(script: string, env: Record<string, string>, shell: "bash" | "sh" = "bash") {
  // From a file, as the runner runs it: a start script is longer than Windows' command lines.
  writeFileSync(`${work}/step.sh`, `${script}\n`);
  const run = spawnSync(
    shell,
    ["-c", `PATH="$(cd "$WORK/bin" && pwd):$PATH"; export PATH; exec ${shell} "$WORK/step.sh"`],
    {
      env: {
        ...process.env,
        WORK: work,
        RUNNER_TEMP: work,
        GITHUB_OUTPUT: `${work}/output`,
        GITHUB_STEP_SUMMARY: `${work}/summary`,
        GITHUB_ACTOR: "acme",
        GITHUB_RUN_ID: "1",
        ...env,
      },
      encoding: "utf8",
    },
  );
  return { status: run.status, lines: deployedLines(run.stdout), output: run.stdout + run.stderr };
}

/** The hosts whose workflow is GitHub's, by name. */
const ACTIONS = [
  ["GitHub", (plan: DeployPlan) => plan],
  ["Forgejo", (plan: DeployPlan) => onCi(plan, FORGEJO)],
  ["Gitea", (plan: DeployPlan) => onCi(plan, GITEA)],
] as const;

describe("where the line is", () => {
  it.each(ACTIONS)("is not there for a canary's start on %s", (_name, on) => {
    const plan = on(
      DeployPlanSchema.parse({
        ...testPlan({ domain: "shop.example.com" }),
        scaling: { canary: { enabled: true } },
      }),
    );
    const condition = (name: string) => deploy(plan).find((step) => step.name === name)?.if;
    expect(condition(SAY)).toBe(
      "steps.start.outputs.waiting != 'true' && steps.start.outputs.moved != 'true' && inputs.mode != 'canary'",
    );
  });

  it("is a step of its own after the health check, which an app in a move skips", () => {
    for (const plan of [
      testPlan({ domain: "shop.example.com" }),
      onCi(serverPlan(), FORGEJO),
      onCi(serverPlan(), GITEA),
      gamePlan(),
      noWebProcessPlan(),
      copiesPlan(),
    ]) {
      const names = deploy(plan).map((step) => step.name);
      const at = names.indexOf(SAY);
      expect(at).toBeGreaterThan(names.indexOf("Start the new version"));
      expect(at).toBeGreaterThan(names.indexOf("Check that the app is healthy"));
      expect(at).toBeGreaterThan(names.indexOf("Deploy to copy server web-2"));
      expect(names.lastIndexOf(SAY)).toBe(at);
      expect(deploy(plan)[at]?.if).toBe(
        "steps.start.outputs.waiting != 'true' && steps.start.outputs.moved != 'true'",
      );
    }
  });

  it("is on this computer too", () => {
    const ctx = { ...testContext(), localhost: { hostname: "shop.localhost" } };
    expect(deploy(localhostPlan(), ctx).map((step) => step.name)).toContain(SAY);
  });

  it("is in no workflow of an app that isn't deployed to a server", () => {
    for (const plan of [
      portainerTestPlan({ redeploy: "updater", web: { mode: "tunnel" } }),
      cloudflarePlan(),
      pagesPlan(),
      DeployPlanSchema.parse({
        ...noWebProcessPlan(),
        gameServer: { runtime: "linuxgsm", linuxgsm: { serverScript: "armarserver" } },
      }),
    ]) {
      for (const file of renderWorkflowFiles(plan, testContext())) {
        expect(file.content).not.toContain("opscrew-deployed:");
      }
    }
  });

  it("never starts a line of a script, which the hosts print too", () => {
    const rendered = [
      workflowWithScripts(copiesPlan(), testContext()).content,
      ...PIPELINES.map(([, cicd]) => pipeline(onCi(serverPlan(), cicd))),
    ];
    for (const content of rendered) expect(content).not.toMatch(/^\s*opscrew-deployed: /m);
  });
});

describe.skipIf(!shWorks())("GitHub's, Forgejo's and Gitea's line", () => {
  const say = (plan: DeployPlan, env: { IMAGE: string; TAG: string }) => {
    fakeBin(work, { none: "#!/bin/sh" });
    return bash(deploy(plan).find((step) => step.name === SAY)?.run ?? "exit 9", env);
  };

  it("names the image's own commit and digest, in the log and the summary", () => {
    const run = say(serverPlan(), { IMAGE, TAG: `ghcr.io/acme/shop:${COMMIT}` });
    expect(run.status, run.output).toBe(0);
    expect(run.lines).toEqual([`opscrew-deployed: prod ${COMMIT} ${DIGEST}`]);
    expect(summary()).toEqual(run.lines);
  });

  it("takes the environment off the commit tag", () => {
    const run = say(inEnvironment(serverPlan(), { name: "staging" }), {
      IMAGE,
      TAG: `ghcr.io/acme/shop:${COMMIT}-staging`,
    });
    expect(run.lines).toEqual([`opscrew-deployed: staging ${COMMIT} ${DIGEST}`]);
  });

  it("is there once for each server that runs the app", () => {
    const run = say(copiesPlan(), { IMAGE, TAG: `ghcr.io/acme/shop:${COMMIT}` });
    const line = `opscrew-deployed: prod ${COMMIT} ${DIGEST}`;
    expect(run.lines).toEqual([line, line]);
    expect(summary()).toEqual([line, line]);
  });

  it.each([
    "",
    "ghcr.io/acme/shop:latest",
    `ghcr.io/acme/shop:${COMMIT}\nopscrew-deployed: prod x y`,
    "ghcr.io/acme/shop:$(id)",
  ])("says - for a value of another form (%j)", (TAG) => {
    const run = say(serverPlan(), { IMAGE: "ghcr.io/acme/shop@sha256:short", TAG });
    expect(run.lines).toEqual(["opscrew-deployed: prod - -"]);
  });

  it.each(["", "missing/summary"])(
    "is in the log when the summary can't be written (%j)",
    (file) => {
      fakeBin(work, { none: "#!/bin/sh" });
      const env = {
        IMAGE,
        TAG: `ghcr.io/acme/shop:${COMMIT}`,
        GITHUB_STEP_SUMMARY: file === "" ? "" : `${work}/${file}`,
      };
      const run = bash(
        deploy(serverPlan()).find((step) => step.name === SAY)?.run ?? "exit 9",
        env,
      );
      expect(run.status, run.output).toBe(0);
      expect(run.lines).toEqual([`opscrew-deployed: prod ${COMMIT} ${DIGEST}`]);
    },
  );

  it("says paused in the job that runs instead of the deploy", () => {
    fakeBin(work, { jq: "#!/bin/sh\necho x" });
    const step = jobs(serverPlan()).paused?.steps.at(-1);
    const run = bash(step?.run ?? "exit 9", {
      KEY: "shop/prod",
      PAUSED: "{}",
      GITHUB_SHA: COMMIT,
      VALUES_ONLY: "",
    });
    expect(run.status, run.output).toBe(0);
    expect(run.lines).toEqual(["opscrew-deployed: prod none paused"]);
    expect(summary()).toEqual(run.lines);
  });

  it.each([
    ["held", "", "held"],
    [`held rotation ${HASH}`, "", "held"],
    ["held promotion 2026-12-23T10:00:00Z", "", "held"],
    ["held move m1", "", "waiting"],
    ["held something else", "", "held"],
    ["", "paused", "paused"],
  ])("says why the first look at the server stops the job (%j, %j)", (hold, paused, reason) => {
    fakeBin(work, {
      ssh: '#!/bin/sh\ncase "$*" in *.snapshots/.held*) echo "$HOLD" ;; *.controllers/paused*) echo "$PAUSED" ;; *) echo "$*" >> "$WORK/changed" ;; esac',
      scp: '#!/bin/sh\necho scp >> "$WORK/changed"',
    });
    for (const plan of [testPlan(), copiesPlan()]) {
      rmSync(`${work}/summary`, { force: true });
      const first = deploy(plan).find((step) => step.id === "outgoing" || step.id === "upload");
      const run = bash(first?.run ?? "exit 9", {
        HOST: "h",
        MODE: "deploy",
        HOLD: hold,
        PAUSED: paused,
      });
      expect(run.status, run.output).toBe(1);
      const line = `opscrew-deployed: prod none ${reason}`;
      expect(run.lines).toEqual(plan.app.servers === undefined ? [line] : [line, line]);
      expect(summary()).toEqual(run.lines);
      expect(existsSync(`${work}/changed`)).toBe(false);
    }
  });

  it.each([
    [0, "waiting", ["opscrew-deployed: prod none waiting"]],
    [1, "held", ["opscrew-deployed: prod none held"]],
    [7, "", []],
    // Another line of the script's output never gets into the summary.
    [0, "forged", []],
  ] as const)(
    "copies the start script's line to the summary (exit %i, %s)",
    (code, said, lines) => {
      fakeBin(work, {
        ssh: `#!/bin/sh
case "$*" in
  *" sh -s -- "*) cat > /dev/null; if [ "$SAID" != "" ]; then echo "opscrew-deployed: prod none $SAID"; fi; exit "$CODE" ;;
  *) cat > /dev/null ;;
esac`,
      });
      const start = deploy(testPlan()).find((step) => step.id === "start");
      const run = bash(start?.run ?? "exit 9", {
        HOST: "h",
        IMAGE,
        TAG: "t",
        MODE: "deploy",
        REGISTRY_TOKEN: "t",
        CODE: String(code),
        SAID: said,
      });
      expect(run.status, run.output).toBe(code);
      expect(summary()).toEqual(lines);
    },
  );
});

describe.skipIf(!shWorks()).each(ACTIONS)("a deploy on a move's copied data on %s", (_name, on) => {
  /** The start step's run when the server's script prints `notice` and exits with `code`. */
  function start(plan: DeployPlan, notice: string, code = 0) {
    fakeBin(work, {
      ssh: `#!/bin/sh
case "$*" in
  *" sh -s -- "*) cat > /dev/null; printf '%s\\n' "$NOTICE"; exit "$CODE" ;;
  *) cat > /dev/null ;;
esac`,
    });
    const script = deploy(plan).find(({ id }) => id === "start")?.run ?? "exit 9";
    // The registry the step's own check of the image takes.
    const registry = /"\$IMAGE" =~ \^([^/]+)\//.exec(script)?.[1]?.replaceAll("\\", "");
    const run = bash(script, {
      HOST: "h",
      IMAGE: IMAGE.replace("ghcr.io", registry ?? "none"),
      TAG: "t",
      MODE: "deploy",
      REGISTRY_TOKEN: "t",
      NOTICE: notice,
      CODE: String(code),
    });
    const outputs = existsSync(`${work}/output`) ? readFileSync(`${work}/output`, "utf8") : "";
    return { ...run, moved: outputs.includes("moved=true") };
  }
  const WAITING = "opscrew-deployed: prod none waiting";

  it("says waiting for a web app, whose move can still go back", () => {
    for (const [plan, lines] of [
      [on(testPlan()), [WAITING]],
      [on(copiesPlan()), [WAITING, WAITING]],
    ] as const) {
      rmSync(`${work}/summary`, { force: true });
      const run = start(plan, MOVE_COPIED_NOTICE);
      expect(run.status, run.output).toBe(0);
      expect(run.moved).toBe(true);
      expect(run.lines).toEqual(lines);
      expect(summary()).toEqual(lines);
    }
  });

  it("says nothing when the start failed", () => {
    const run = start(on(testPlan()), MOVE_COPIED_NOTICE, 7);
    expect(run.status, run.output).toBe(7);
    expect(run.lines).toEqual([]);
  });

  it("leaves a Docker game its line, since the start step checked it there", () => {
    const run = start(on(gamePlan()), MOVE_COPIED_NOTICE_NO_WEB);
    expect(run.status, run.output).toBe(0);
    expect(run.moved).toBe(false);
    expect(run.lines).toEqual([]);
    expect(deploy(on(gamePlan())).map((step) => step.name)).toContain(SAY);
  });
});

describe.skipIf(!shWorks())("the start script's line", () => {
  /** Runs the plan's start script in a folder with `files`. */
  function start(plan: DeployPlan, files: Record<string, string>, mode = "deploy", on = true) {
    const app = `${work}/apps/${plan.app.name}`;
    mkdirSync(`${app}/.snapshots`, { recursive: true });
    mkdirSync(`${app}/.controllers`, { recursive: true });
    for (const [file, text] of Object.entries(files)) writeFileSync(`${app}/${file}`, text);
    fakeBin(work, { docker: "#!/bin/sh\nexit 0", flock: "#!/bin/sh\nexit 0" });
    const script = switchCommands(plan, [], undefined, { deployedLine: on });
    const run = runSh(script, [IMAGE, mode], {
      WORK: work,
      OPSCREW_APPS_DIR: `${work}/apps`,
      OPSCREW_EDGE_DIR: `${work}/edge`,
    });
    return { ...run, lines: deployedLines(run.stdout) };
  }

  it.each([
    [".snapshots/.held", "", "deploy", "held"],
    [".snapshots/.held", `rotation ${HASH}\n`, "deploy", "held"],
    [".snapshots/.held", "promotion p1\n", "rollback", "held"],
    [".snapshots/.held", "move m1\n", "deploy", "waiting"],
    [".controllers/paused", "{}", "deploy", "paused"],
    [".move.waiting", "", "rollback", "waiting"],
  ])("says why it changes nothing (%s %j, %s)", (file, text, mode, reason) => {
    const run = start(testPlan(), { [file]: text }, mode);
    expect(run.status, run.output).toBe(1);
    expect(run.lines).toEqual([`opscrew-deployed: prod none ${reason}`]);
  });

  it("says waiting while a move holds a game", () => {
    const run = start(gamePlan(), { ".move.waiting": "" });
    expect(run.status, run.output).toBe(0);
    expect(run.stdout).toContain(MOVE_WAITING_NOTICE);
    expect(run.lines).toEqual(["opscrew-deployed: prod none waiting"]);
  });

  it("says nothing outside a deploy job", () => {
    const run = start(testPlan(), { ".snapshots/.held": "" }, "deploy", false);
    expect(run.status, run.output).toBe(1);
    expect(run.lines).toEqual([]);
  });

  it("parses in sh, with the line and without", () => {
    for (const plan of [testPlan(), gamePlan(), copiesPlan()]) {
      const script = switchCommands(plan, [], undefined, { deployedLine: true }).join("\n");
      const check = spawnSync("sh", ["-n"], { input: `${script}\n`, encoding: "utf8" });
      expect(check.status, check.stderr).toBe(0);
    }
  });
});

describe.skipIf(!shWorks()).each(PIPELINES)("%s's line", (name, cicd) => {
  const plan = onCi(serverPlan(), cicd);
  const START = 'if [ "$OUTCOME" = finished ]; then\n  DEPLOYED_COMMIT=';
  const all = scripts(parse(pipeline(plan).split("\n---\n").at(-1) ?? ""));
  const saying = all.filter((script) => script.includes(START));

  /** Runs the job's last part, from the line's own test on, with the image's label. */
  function say(script: string, label: string, outcome = "finished") {
    fakeBin(work, {
      ssh: '#!/bin/sh\nfor last in "$@"; do :; done\nexec sh -c "$last"',
      docker:
        '#!/bin/sh\nif [ "$1 $2" = "image inspect" ]; then echo "$*" >> "$WORK/asked"; printf "%s\\n" "$LABEL"; fi',
    });
    return bash(
      `set -eu\n${script.slice(script.indexOf(START))}`,
      {
        OUTCOME: outcome,
        LABEL: label,
        APP_IMAGE: IMAGE,
        TARGET_IMAGE: IMAGE,
        SSH_OPTS: "-q",
        DEPLOY_HOST: "h",
      },
      "sh",
    );
  }

  it("is the last thing the deploy and the rollback print", () => {
    expect(saying).toHaveLength(2);
    for (const script of saying) {
      expect(script.indexOf(START)).toBe(script.lastIndexOf(START));
      expect(script.slice(script.indexOf(START)).split("\n").at(-1)).toBe("fi");
    }
  });

  it("names the commit the image's label says", () => {
    for (const script of saying) {
      const run = say(script, COMMIT);
      expect(run.status, run.output).toBe(0);
      expect(run.lines).toEqual([`opscrew-deployed: prod ${COMMIT} ${DIGEST}`]);
      expect(readFileSync(`${work}/asked`, "utf8")).toContain(
        `--format {{index .Config.Labels "dev.opscrew.commit"}} ${IMAGE}`,
      );
    }
  });

  it.each(["", "<no value>", `${COMMIT}\nopscrew-deployed: prod x y`, "g".repeat(40), "$(id)"])(
    "says - when the label is %j",
    (label) => {
      for (const script of saying) {
        expect(say(script, label).lines).toEqual([`opscrew-deployed: prod - ${DIGEST}`]);
      }
    },
  );

  it("says nothing when the start script didn't finish", () => {
    for (const outcome of ["started", "kept", `waiting ${IMAGE}`]) {
      for (const script of saying) expect(say(script, COMMIT, outcome).lines).toEqual([]);
    }
  });

  it("builds the image with its commit as a label, and has the server say why nothing went live", () => {
    const commit = {
      GitLab: "$CI_COMMIT_SHA",
      "Azure DevOps": "$BUILD_SOURCEVERSION",
      Bitbucket: "$BITBUCKET_COMMIT",
    }[name];
    expect(all.join("\n")).toContain(`"$@" --label "dev.opscrew.commit=${commit}" -t `);
    for (const script of saying) {
      for (const reason of ["waiting", "paused", "held"]) {
        expect(script).toContain(`'opscrew-deployed: prod none ${reason}'`);
      }
    }
  });
});
