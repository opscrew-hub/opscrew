// biome-ignore-all lint/suspicious/noTemplateCurlyInString: shell and pipeline syntax, not JavaScript templates.
// Feature 122, T12203: the deploy reads the app's deploy secrets from the store on its own server
// (FR-12205, FR-12206, SC-12201), and every other plan's pipeline stays as it was (SC-12204).
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DEPLOY_SECRETS_LOCK,
  DEPLOY_SECRETS_STORE,
  DEPLOY_SECRETS_VERSION_FILE,
} from "@opscrew/connector-ssh-host";
import { fakeSecret } from "@opscrew/core/testing";
import { type CicdProvider, type DeployPlan, DeployPlanSchema } from "@opscrew/plan-schema";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parseAllDocuments } from "yaml";
import { noWebCommandPlan, testContext, testPlan } from "../__fixtures__/plans";
import type { RuntimeContext } from "../runtime";
import { nativePlan } from "./__fixtures__/native-servers";
import { write } from "./__fixtures__/sh";
import {
  DEPLOY_SECRETS,
  deploySecretNamesFor,
  renderWorkflowFiles,
  SECRET_STORE,
  SECRET_STORE_USED_FILE,
  storedDeployValues,
} from "./index";

/** Every host with a runner for the app's own server, and its registry. */
const HOSTS = {
  "github-actions": "ghcr",
  "gitlab-ci": "gitlab-registry",
  "forgejo-actions": "forgejo-registry",
  "gitea-actions": "gitea-registry",
} as const;
type Host = keyof typeof HOSTS;
const HOST_IDS = Object.keys(HOSTS) as Host[];

const ctx = (more: Partial<RuntimeContext> = {}): RuntimeContext => ({
  ...testContext(),
  originTls: { hostnames: ["shop.example.com"] },
  serverAgent: "on",
  ...more,
});

/** `plan` on `host`, deployed by the server's runner, with its secrets on the server or at the host. */
function on(
  plan: DeployPlan,
  host: CicdProvider,
  more: Record<string, unknown> = {},
  secrets: "server" | "host" = "server",
): DeployPlan {
  const { workflowPath: _path, registry: _registry, ...cicd } = plan.cicd;
  return DeployPlanSchema.parse({
    ...plan,
    cicd: { ...cicd, provider: host, registry: HOSTS[host as Host] },
    environment: {
      deploySource: { from: "main" },
      runner: "server",
      ...(secrets === "host" ? {} : { secrets }),
    },
    ...more,
  });
}

const web = () => {
  const plan = testPlan({ domain: "shop.example.com" });
  return DeployPlanSchema.parse({
    ...plan,
    security: { ...plan.security, basicAuth: { username: "team" } },
  });
};
const AGENT = {
  enabled: true,
  console: "linuxgsm",
  allowedActions: ["status", "world-backup"],
  worldDir: "world",
  backupLimits: { dir: "backups", maxCount: 3, minFreeDiskMb: 1024 },
  rcon: { port: 19999, passwordVar: "RCON_PASSWORD", protocol: "bercon", dialect: "arma-reforger" },
  controls: [{ id: "players.list", version: 1, handler: "players.list" }],
};
const nativeGame = (postgres = false) => {
  const plan = nativePlan("own", { postgres });
  return DeployPlanSchema.parse({ ...plan, gameServer: { ...plan.gameServer, agent: AGENT } });
};
const APPS: Record<string, () => DeployPlan> = {
  "a web app": web,
  "an app without a web process": () => noWebCommandPlan(),
  "a native game": () => nativeGame(),
  "a native game with a database": () => nativeGame(true),
};
const CASES = HOST_IDS.flatMap((host) => Object.keys(APPS).map((app) => [host, app] as const));
const planOf = (host: Host, app: string, secrets?: "host") => {
  const plan = APPS[app]?.();
  if (plan === undefined) throw new Error(app);
  return on(plan, host, {}, secrets);
};
const context = (app: string) =>
  ctx(app === "a web app" ? {} : { originTls: undefined, serverAgent: undefined });

const textOf = (plan: DeployPlan, c: RuntimeContext) =>
  renderWorkflowFiles(plan, c)
    .map(({ content }) => content)
    .join("\n");

/** The secrets and the host's own variables that `text` reads from the Git host. */
function readFromHost(host: Host, text: string): string[] {
  const found =
    host === "gitlab-ci"
      ? [...text.matchAll(/\$\{?(OPSCREW_[A-Z0-9_]+)/g)]
      : [...text.matchAll(/\$\{\{[^}]*\}\}/g)].flatMap(([expression]) => [
          ...expression.matchAll(/\b(?:secrets|vars)\.([A-Za-z0-9_]+)|\bsecrets\b/g),
        ]);
  return [...new Set(found.map((match) => match[1] ?? match[0]))].sort();
}

/** GitLab's inputs and the variables OpsCrew's own script sets. */
const GITLAB_OWN =
  /^OPSCREW_(MODE|TARGET|ROLLBACK_TO|CLOUD_JOB|CLOUD_ARGS|CLOUD_RUNNER|DEPLOY_[UG]ID|RUN_ID|APPS_DIR|EDGE_DIR|CONTROLLER_ROLLBACK|SNAPSHOT_FUNCTIONS)$/;

describe("no secret at the Git host but the job's own (122, FR-12206, SC-12201)", () => {
  it.each(CASES)("%s: %s", (host, app) => {
    const plan = planOf(host, app);
    const native = app.startsWith("a native game");
    const read = readFromHost(host, textOf(plan, context(app))).filter(
      (name) => host !== "gitlab-ci" || !GITLAB_OWN.test(name),
    );
    const allowed = [
      ...(native ? [] : ["OPSCREW_BUILD_ENV"]),
      ...(host === "gitlab-ci" ? [] : ["GITHUB_TOKEN"]),
      ...(host === "forgejo-actions" || host === "gitea-actions" ? ["OPSCREW_REGISTRY_TOKEN"] : []),
      // No secret: the user pauses the deploys with it.
      "OPSCREW_DEPLOY_PAUSED",
    ];
    expect(read.filter((name) => !allowed.includes(name))).toEqual([]);
    expect(deploySecretNamesFor(plan).filter((name) => !allowed.includes(name))).toEqual([]);

    // The same plan with its secrets at the host names more: the search finds them.
    const before = readFromHost(host, textOf(planOf(host, app, "host"), context(app)));
    expect(before).toContain(native ? "OPSCREW_GAME_AGENT_TOKEN" : "OPSCREW_APP_ENV");
  });

  it.each(HOST_IDS)("%s: an environment's pipeline reads the store by the names there", (host) => {
    const base = web();
    const plan = on({ ...base, app: { ...base.app, name: "shop-staging" } }, host, {
      environment: {
        name: "staging",
        deploySource: { from: "main" },
        runner: "server",
        secrets: "server",
      },
    });
    const text = textOf(plan, ctx());
    expect(text).toContain("/srv/apps/shop-staging/.deploy-secrets");
    expect(text).not.toContain("OPSCREW_STAGING_APP_ENV");
    expect(text).not.toContain("OPSCREW_STAGING_BASIC_AUTH");
  });

  it("names the store as the host plan that writes it does", () => {
    expect(SECRET_STORE).toEqual({
      folder: DEPLOY_SECRETS_STORE,
      lock: DEPLOY_SECRETS_LOCK,
      version: DEPLOY_SECRETS_VERSION_FILE,
    });
  });

  it("says what the store must have, and what the deploy goes on without", () => {
    const names = (plan: DeployPlan, c: RuntimeContext) =>
      storedDeployValues(plan, c).map(({ name, optional }) => (optional ? `${name}?` : name));
    expect(names(planOf("github-actions", "a web app"), ctx())).toEqual([
      "OPSCREW_APP_ENV",
      "OPSCREW_SERVICE_DB_ENV",
      "OPSCREW_ORIGIN_TLS",
      "OPSCREW_AGENT_URL?",
      "OPSCREW_AGENT_TOKEN?",
      "OPSCREW_BASIC_AUTH",
    ]);
    expect(names(planOf("gitlab-ci", "a native game"), testContext())).toEqual([
      "OPSCREW_GAME_AGENT_URL?",
      "OPSCREW_GAME_AGENT_TOKEN?",
      "OPSCREW_GAME_RCON_PASSWORD",
    ]);
  });
});

interface Step {
  name?: string;
  uses?: string;
  if?: string;
  run?: string;
}

/** The scripts of the deploy job in order, each with its name. */
function deploySteps(plan: DeployPlan, c: RuntimeContext): Step[] {
  const [workflow, ...files] = renderWorkflowFiles(plan, c);
  const steps = parseAllDocuments(workflow.content)[0]?.toJS().jobs.deploy.steps as Step[];
  return steps.map((step) => {
    const moved = files.find(({ path }) => step.run?.includes(path) === true);
    return moved === undefined ? step : { ...step, run: moved.content };
  });
}

const CHECK = "Check that the server has the app's deploy secrets";
const USED = "Note which deploy secrets this deploy read";

describe("the steps of GitHub, Forgejo and Gitea (122, FR-12205)", () => {
  it.each(["github-actions", "forgejo-actions", "gitea-actions"] as const)(
    "%s: checks the store first and notes its version last, after a deploy that worked",
    (host) => {
      for (const app of Object.keys(APPS)) {
        const steps = deploySteps(planOf(host, app), context(app));
        const scripts = steps.filter(({ run }) => run !== undefined);
        expect(scripts[0]?.name, app).toBe(CHECK);
        const used = steps.findIndex(({ name }) => name === USED);
        const check = steps.findIndex(({ name }) =>
          /healthy|^Check .*\.service$|keeps running|responds/.test(name ?? ""),
        );
        expect(used, app).toBeGreaterThan(check);
        if (app === "a web app") {
          expect(steps[used]?.if).toContain("steps.start.outputs.waiting != 'true'");
        }
      }
    },
  );

  it("renders no such step for a plan with its secrets at the Git host", () => {
    for (const [host, app] of CASES) {
      const text = textOf(planOf(host, app, "host"), context(app));
      expect(text).not.toContain(SECRET_STORE.folder);
    }
  });
});

/** Every script of GitLab's job `id`. */
function gitlabJob(plan: DeployPlan, c: RuntimeContext, id: string) {
  const docs = parseAllDocuments(renderWorkflowFiles(plan, c)[0].content);
  const job = docs.at(-1)?.toJS()[id] as { script: string[]; after_script?: string[] };
  return { script: job.script, after: job.after_script ?? [] };
}

describe("GitLab's job (122, FR-12205)", () => {
  it("reads the store before anything else, in a deploy and in a rollback, and not to undo one", () => {
    const plan = planOf("gitlab-ci", "a web app");
    for (const id of ["deploy", "rollback"]) {
      const { script, after } = gitlabJob(plan, ctx(), id);
      expect(script[0]).toBe("set -eu");
      expect(script[1]).toContain('_stored_APP_ENV="$(cat "$store/OPSCREW_APP_ENV")"');
      expect(script.join("\n")).toContain(SECRET_STORE_USED_FILE);
      expect(after.join("\n")).not.toContain(SECRET_STORE.folder);
    }
  });
});

// Links, modes and flock: what Git Bash doesn't have.
describe.skipIf(process.platform === "win32")("the store read in a real shell (122)", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "opscrew-store-"));
    mkdirSync(join(dir, "srv/apps/shop"), { recursive: true });
    mkdirSync(join(dir, "tmp"));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));
  const app = () => join(dir, "srv/apps/shop");

  /** A store with `values`, as the host plan leaves it. */
  function store(values: Record<string, string>, id = "aaaa1111bbbb2222") {
    const set = `${SECRET_STORE.folder}-${id}`;
    for (const [name, value] of Object.entries(values)) write(join(app(), set, name), value);
    const names = Object.keys(values).sort().join(" ");
    write(join(app(), set, "version"), `id=${id}\ntime=2027-01-01T00:00:00Z\nnames=${names}\n`);
    write(join(app(), SECRET_STORE.lock), "");
    rmSync(join(app(), SECRET_STORE.folder), { recursive: true, force: true });
    symlinkSync(set, join(app(), SECRET_STORE.folder));
  }

  function sh(script: string, shell: string[] = ["bash", "-eo", "pipefail"], env = {}) {
    const [command = "bash", ...args] = shell;
    const run = spawnSync(command, [...args, "-s"], {
      input: script.replaceAll("/srv/", `${dir}/srv/`),
      env: { PATH: process.env.PATH, RUNNER_TEMP: join(dir, "tmp"), ...env },
      encoding: "utf8",
    });
    return { status: run.status, output: `${run.stdout}${run.stderr}`, stdout: run.stdout };
  }

  const values = () => ({
    OPSCREW_APP_ENV: `STRIPE=${fakeSecret("stripe-live-key")}\nMODE=a b%c "d" $e\n`,
    OPSCREW_ORIGIN_TLS: "-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----\n",
    OPSCREW_SERVICE_DB_ENV: "POSTGRES_DB=shop\n",
    OPSCREW_BASIC_AUTH: "team:x$y",
  });
  const plan = () => planOf("github-actions", "a web app");
  const c = () => ctx({ serverAgent: undefined });
  const checkScript = () => deploySteps(plan(), c()).find(({ name }) => name === CHECK)?.run ?? "";
  /** The upload step up to the last line that reads the store, then `then`. */
  const readScript = (then: string) => {
    const upload = deploySteps(plan(), c()).find(({ run }) => run?.includes("cp -r") === true);
    const run = upload?.run ?? "";
    const end = "unset store store_names store_name\n";
    const mask = run.indexOf("\n", run.indexOf("::add-mask::")) + 1;
    expect(mask).toBeGreaterThan(run.indexOf(end));
    return `${run.slice(0, mask)}${then}\n`;
  };

  it("passes with a whole set, and remembers its version id", () => {
    store(values());
    const run = sh(checkScript());
    expect(run).toMatchObject({ status: 0, output: "" });
    expect(readFileSync(join(dir, "tmp/opscrew-deploy-secrets"), "utf8")).toBe(
      "aaaa1111bbbb2222\n",
    );
  });

  it.each<[string, () => void, string]>([
    ["there is none", () => {}, "are missing"],
    [
      "a secret the plan needs isn't in it",
      () => store({ OPSCREW_APP_ENV: "A=1\n", OPSCREW_SERVICE_DB_ENV: "" }),
      "are incomplete: OPSCREW_ORIGIN_TLS is missing",
    ],
    [
      "a file of it is gone",
      () => {
        store(values());
        rmSync(join(app(), SECRET_STORE.folder, "OPSCREW_BASIC_AUTH"));
      },
      "are damaged: OPSCREW_BASIC_AUTH is gone",
    ],
    [
      "its version id is gone",
      () => {
        store(values());
        write(join(app(), SECRET_STORE.folder, "version"), "names=OPSCREW_APP_ENV\n");
      },
      "are damaged",
    ],
  ])("stops before anything changes when %s, naming the command", (_what, make, says) => {
    make();
    for (const run of [
      sh(checkScript()),
      sh(readScript("echo went on")),
      sh(gitlabJob(planOf("gitlab-ci", "a web app"), c(), "deploy").script.join("\n"), ["sh"]),
    ]) {
      expect(run.status).toBe(1);
      expect(run.output).toContain(says);
      expect(run.output).toContain("Run `opscrew provision");
      expect(run.output).not.toContain("went on");
    }
    expect(sh(checkScript()).output).toContain("::error::The app's deploy secrets on its server");
    expect(existsSync(join(app(), "app.env"))).toBe(false);
  });

  it("gives the step each value, that no program it starts inherits", () => {
    const set = values();
    store(set);
    const show = [
      'printf "%s\\n" "$OPSCREW_APP_ENV" > "$RUNNER_TEMP/app"',
      'printf "%s\\n" "$OPSCREW_BASIC_AUTH" > "$RUNNER_TEMP/auth"',
      'env > "$RUNNER_TEMP/env"',
      '[ ! -e /proc/self/fd/8 ] || echo "the lock is still held"',
    ].join("\n");
    // A variable of the same name that the runner has would be exported.
    const run = sh(readScript(show), undefined, { OPSCREW_APP_ENV: "STRIPE=the runner's" });
    expect(run.status).toBe(0);
    expect(readFileSync(join(dir, "tmp/app"), "utf8")).toBe(set.OPSCREW_APP_ENV);
    expect(readFileSync(join(dir, "tmp/auth"), "utf8")).toBe(`${set.OPSCREW_BASIC_AUTH}\n`);
    expect(readFileSync(join(dir, "tmp/env"), "utf8")).not.toContain("OPSCREW_");
    expect(run.output).not.toContain("still held");
  });

  it("hides each line in the job's log, and prints nothing else", () => {
    const set = values();
    store(set);
    const lines = sh(readScript("")).stdout.split("\n").filter(Boolean);
    expect(lines.every((line) => line.startsWith("::add-mask::"))).toBe(true);
    expect(lines).toContain(`::add-mask::${set.OPSCREW_APP_ENV.split("\n")[0]}`);
    expect(lines).toContain('::add-mask::MODE=a b%25c "d" $e');
  });

  it("gives the native agent's step its values, before it clears their names", () => {
    const game = on(nativeGame(), "github-actions");
    const step = deploySteps(game, testContext()).find(({ name }) => name?.includes("native game"));
    const run = step?.run ?? "";
    const part = run.slice(0, run.indexOf("_endpoint="));
    const token = fakeSecret("cloudflare-token");
    store({
      OPSCREW_GAME_AGENT_URL: "wss://dashboard.example.com/game-agent",
      OPSCREW_GAME_AGENT_TOKEN: token,
      OPSCREW_GAME_RCON_PASSWORD: "p".repeat(24),
    });
    // The game's own name, as the plan has it.
    const named = part.replaceAll(`/srv/apps/${game.app.name}`, "/srv/apps/shop");
    const then =
      'printf "%s|%s|%s\\n" "$_url" "$_token" "$_rcon" > "$RUNNER_TEMP/got"; env > "$RUNNER_TEMP/env"';
    expect(sh(`${named}\n${then}\n`).status).toBe(0);
    expect(readFileSync(join(dir, "tmp/got"), "utf8")).toBe(
      `wss://dashboard.example.com/game-agent|${token}|${"p".repeat(24)}\n`,
    );
    expect(readFileSync(join(dir, "tmp/env"), "utf8")).not.toContain(token);

    // Neither the address nor the token yet: the step goes on, and says that the agent waits.
    store({ OPSCREW_GAME_RCON_PASSWORD: "p".repeat(24) }, "cccc3333dddd4444");
    expect(sh(`${named}\n${then}\n`).status).toBe(0);
    expect(readFileSync(join(dir, "tmp/got"), "utf8")).toBe(`||${"p".repeat(24)}\n`);
  });

  it("fills GitLab's own variables, and leaves the version id once the deploy worked", () => {
    const set = values();
    store(set);
    const { script } = gitlabJob(planOf("gitlab-ci", "a web app"), c(), "deploy");
    const used = script.find((line) => line.includes(SECRET_STORE_USED_FILE)) ?? "";
    const part = (outcome: string) =>
      [
        ...script.slice(0, 2),
        'printf "%s\\n" "$_stored_APP_ENV" > "$RUNNER_TEMP/app"; env > "$RUNNER_TEMP/env"',
        `OUTCOME=${outcome}`,
        used,
      ].join("\n");
    const marker = join(app(), SECRET_STORE_USED_FILE);
    expect(sh(part("waiting"), ["sh"])).toMatchObject({ status: 0, output: "" });
    expect(existsSync(marker)).toBe(false);
    expect(sh(part("finished"), ["sh"])).toMatchObject({ status: 0, output: "" });
    expect(readFileSync(marker, "utf8")).toBe("aaaa1111bbbb2222\n");
    expect(readFileSync(join(dir, "tmp/app"), "utf8")).toBe(set.OPSCREW_APP_ENV);
    expect(readFileSync(join(dir, "tmp/env"), "utf8")).not.toContain("STRIPE");
  });

  it("leaves the version id of the set that was read on the GitHub family too", () => {
    store(values());
    const steps = deploySteps(plan(), c());
    expect(sh(checkScript()).status).toBe(0);
    expect(sh(steps.find(({ name }) => name === USED)?.run ?? "").status).toBe(0);
    expect(readFileSync(join(app(), SECRET_STORE_USED_FILE), "utf8")).toBe("aaaa1111bbbb2222\n");
  });
});

describe("the plan keeps what the image shows at the Git host (122, FR-12206)", () => {
  it("has the build's plain values there, and no secret ones", () => {
    const text = textOf(planOf("github-actions", "a web app"), ctx());
    expect(text).toContain("secrets.OPSCREW_BUILD_ENV");
    expect(text).not.toContain(DEPLOY_SECRETS.buildSecrets);
  });
});
