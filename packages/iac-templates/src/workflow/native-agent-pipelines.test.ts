// biome-ignore-all lint/suspicious/noTemplateCurlyInString: shell and pipeline syntax, not JavaScript templates.
// #637: outside GitHub too, a bare-metal LinuxGSM game's deploy gives its agent the address, the
// token and RCON's password, by the rules of GitHub's step. The whole rendered script runs here.
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type DeployPlan, DeployPlanSchema } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { parseAllDocuments } from "yaml";
import { testContext, testPlan } from "../__fixtures__/plans";
import type { RuntimeContext } from "../runtime";
import { checkGameServerAgent, gameAgentApprovalNote } from "../runtime/game-agent";
import { nativePlan } from "./__fixtures__/native-servers";
import { fakeBin, shWorks, write } from "./__fixtures__/sh";
import { gameAgentVariables } from "./game-agent";
import { DEPLOY_SECRETS, deploySecretName, renderWorkflow } from "./index";

const URL_NAME = "OPSCREW_GAME_AGENT_URL";
const TOKEN_NAME = "OPSCREW_GAME_AGENT_TOKEN";
/** Bitbucket's one variable: the address, a space and the token. */
const CONNECTION_NAME = "OPSCREW_GAME_AGENT_CONNECTION";
const RCON_NAME = "OPSCREW_GAME_RCON_PASSWORD";

const CICD = {
  "gitlab-ci": { registry: "gitlab-registry" },
  "azure-pipelines": { registry: "acr", registryHost: "acmeshop.azurecr.io" },
  "bitbucket-pipelines": { registry: "bitbucket-packages" },
  "forgejo-actions": { registry: "forgejo-registry" },
  "gitea-actions": { registry: "gitea-registry" },
} as const;
type Provider = keyof typeof CICD;
/** Those whose deploy is a POSIX sh script; Forgejo and Gitea run GitHub's own step. */
const PIPELINES = ["gitlab-ci", "azure-pipelines", "bitbucket-pipelines"] as const;

const context = (): RuntimeContext => ({
  ...testContext(),
  pinnedTarget: { host: "198.51.100.10", knownHosts: "198.51.100.10 ssh-ed25519 AAAATestKey" },
});

/** What RCON on bare metal needs beside it: the helper that writes the game's config. */
const BACKUP = {
  allowedActions: ["status", "world-backup"],
  worldDir: "world",
  backupLimits: { dir: "backups", maxCount: 3, minFreeDiskMb: 1024 },
};
const BERCON = {
  ...BACKUP,
  rcon: { port: 19999, passwordVar: "RCON_PASSWORD", protocol: "bercon", dialect: "arma-reforger" },
  controls: [{ id: "players.list", version: 1, handler: "players.list" }],
};
const SATISFACTORY = {
  ...BACKUP,
  console: "rcon",
  rcon: { port: 7777, passwordVar: "RCON_PASSWORD", protocol: "satisfactory" },
};

/** The native game `bot` on `provider`, with an agent that has `more` (none with `false`). */
function planOn(
  provider: Provider | "github-actions",
  more: Record<string, unknown> | false = {},
  o: {
    postgres?: boolean;
    serverScript?: string;
    environment?: Record<string, unknown>;
  } = {},
): DeployPlan {
  const base = nativePlan("own", { postgres: o.postgres ?? false });
  const { workflowPath: _path, ...github } = base.cicd;
  return DeployPlanSchema.parse({
    ...base,
    gameServer: {
      runtime: "linuxgsm",
      linuxgsm: { serverScript: o.serverScript ?? "armarserver" },
      ...(more === false
        ? {}
        : {
            agent: { enabled: true, console: "linuxgsm", allowedActions: ["status"], ...more },
          }),
    },
    ...(o.environment === undefined ? {} : { environment: o.environment }),
    ...(o.environment?.name === undefined
      ? {}
      : { app: { ...base.app, name: `${base.app.name}-${o.environment.name}` } }),
    cicd: provider === "github-actions" ? github : { provider, branch: "main", ...CICD[provider] },
  });
}

/** Every step of `plan`'s pipelines: its script, and the variables Azure maps into it. */
function stepsOf(plan: DeployPlan): { script: string; env: Record<string, string> }[] {
  const steps: { script: string; env: Record<string, string> }[] = [];
  const visit = (node: unknown): void => {
    if (typeof node !== "object" || node === null) return;
    if ("script" in node && node.script !== undefined) {
      const { script } = node;
      steps.push({
        script: Array.isArray(script) ? script.join("\n") : String(script),
        env: ("env" in node ? node.env : {}) as Record<string, string>,
      });
    }
    for (const [key, value] of Object.entries(node)) if (key !== "script") visit(value);
  };
  for (const doc of parseAllDocuments(renderWorkflow(plan, context()).content)) visit(doc.toJS());
  return steps;
}

/** Its one deploy step. */
function deployStep(plan: DeployPlan): { script: string; env: Record<string, string> } {
  const found = stepsOf(plan).filter((step) => step.script.includes("OPSCREW_NATIVE"));
  expect(found).toHaveLength(1);
  return found[0] as { script: string; env: Record<string, string> };
}

/** A made-up token of the form the dashboard gives a game's agent. */
const gameToken = () => `opscrew_game_agent_${randomBytes(36).toString("base64url")}`;
const password = () => randomBytes(16).toString("hex");
const url = "wss://dashboard.example.com/game-agent";
/** The two values as `provider` stores them, under the environment's `prefix`. */
const connection = (
  provider: Provider,
  address: string,
  token: string,
  prefix = "OPSCREW_",
): Record<string, string> =>
  provider === "bitbucket-pipelines"
    ? { [CONNECTION_NAME.replace("OPSCREW_", prefix)]: `${address} ${token}` }
    : { [URL_NAME]: address, [TOKEN_NAME.replace("OPSCREW_", prefix)]: token };

const FAKE_SSH = [
  "#!/bin/sh",
  'while [ "$1" != "deploy@198.51.100.10" ]; do shift; done',
  "shift",
  'echo "ssh $*" >> "$WORK/calls.log"',
  'env >> "$WORK/env.log"',
  // The script that checks the game: only that it is reached.
  'if [ "$*" = "sh -s" ]; then cat > /dev/null; echo checked >> "$WORK/calls.log"; exit 0; fi',
  'exec sh -c "$*"',
].join("\n");
const LOGGED = (name: string, then = "") =>
  `#!/bin/sh\necho "${name} $*" >> "$WORK/calls.log"\nenv >> "$WORK/env.log"\n${then}`;

/** Runs the whole deploy of `plan` with `values` as its variables; `@FILE@` is a file's path. */
function deploy(
  plan: DeployPlan,
  values: Record<string, string>,
  o: { file?: string; inactive?: boolean } = {},
) {
  const work = mkdtempSync(join(tmpdir(), "opscrew-native-pipeline-"));
  try {
    const app = `${work}/srv/apps/${plan.app.name}`;
    write(`${app}/game-agent.env`, "OLD=credentials\n");
    write(`${work}/value`, `${o.file ?? ""}\r\n`);
    write(`${work}/home/.keep`, "");
    fakeBin(work, {
      ssh: FAKE_SSH,
      scp: LOGGED("scp"),
      apk: "#!/bin/sh",
      systemctl: LOGGED("systemctl", o.inactive ? "exit 3" : ""),
    });
    const { script, env: mapped } = deployStep(plan);
    // On the server itself the game's check has no ssh to fake.
    const local = plan.environment?.runner === "server";
    const end = local ? script.lastIndexOf("sh -s <<'OPSCREW_NATIVE'") : script.length;
    write(
      `${work}/deploy.sh`,
      script
        .slice(0, end)
        .replaceAll("/srv/apps/", `${work}/srv/apps/`)
        // A Bitbucket step sets its own PATH, so the fakes go in there.
        .replace("export PATH=", `export PATH=${work}/bin:`),
    );
    chmodSync(`${work}/deploy.sh`, 0o700);
    const secrets: Record<string, string> = {
      [deploySecretName(plan, DEPLOY_SECRETS.host)]: "198.51.100.10",
      ...values,
    };
    // Azure passes a variable its group doesn't have as the macro itself.
    const env = plan.cicd.provider === "azure-pipelines" ? { ...mapped } : { ...secrets };
    for (const [name, macro] of Object.entries(env)) {
      const variable = /^\$\((\w+)\)$/.exec(macro)?.[1];
      env[name] = ((variable && secrets[variable]) ?? macro).replace("@FILE@", `${work}/value`);
    }
    const result = spawnSync("sh", [`${work}/deploy.sh`], {
      cwd: work,
      encoding: "utf8",
      input: "",
      env: {
        PATH: `${work}/bin:${process.env.PATH}`,
        HOME: `${work}/home`,
        TMPDIR: work,
        AGENT_TEMPDIRECTORY: work,
        WORK: work,
        // A run may bring its own variables: none of these may be exported on.
        _agent_token: "outside",
        _agent_rcon: "outside",
        ...env,
      },
    });
    const read = (file: string) => (existsSync(file) ? readFileSync(file, "utf8") : "");
    const file = `${app}/game-agent.env`;
    return {
      status: result.status,
      output: `${result.stdout}${result.stderr}`,
      calls: read(`${work}/calls.log`),
      env: read(`${work}/env.log`),
      file: existsSync(file) ? readFileSync(file, "utf8") : undefined,
      mode: existsSync(file) ? statSync(file).mode & 0o777 : undefined,
    };
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}
type Done = ReturnType<typeof deploy>;

/** That no output, call or other program's environment had any of `values`. */
function expectUnseen(done: Done, ...values: string[]) {
  for (const value of values) expect(done.output + done.calls + done.env).not.toContain(value);
  expect(done.env).not.toMatch(/^_agent/m);
}

const runs = shWorks() && process.platform !== "win32";

describe.each(PIPELINES)("a bare-metal game's agent from %s (#637)", (provider) => {
  const single = provider === "bitbucket-pipelines";

  it("is delivered after the checks of the server and before the game's own", () => {
    for (const postgres of [false, true]) {
      const { script } = deployStep(planOn(provider, {}, { postgres }));
      const at = [
        script.indexOf(`unset ${gameAgentVariables(planOn(provider)).join(" ")}`),
        script.indexOf("id_deploy"),
        script.indexOf(".game-agent.env.XXXXXXXX"),
        script.indexOf("systemctl is-active --quiet opscrew-game-agent-bot.service"),
        script.indexOf("<<'OPSCREW_NATIVE'"),
      ];
      expect(at.every((position) => position > -1)).toBe(true);
      expect([...at].sort((a, b) => a - b)).toEqual(at);
    }
  });

  it("leaves a deploy without the agent as it was", () => {
    const { content } = renderWorkflow(planOn(provider, false), context());
    expect(content).not.toMatch(/game-agent|GAME_AGENT|GAME_RCON|_agent/);
    const off = planOn(provider, { enabled: false });
    expect(renderWorkflow(off, context()).content).toBe(content);
  });

  it("asks for RCON's password only when the plan has RCON", () => {
    expect(renderWorkflow(planOn(provider), context()).content).not.toContain(RCON_NAME);
    expect(renderWorkflow(planOn(provider, BERCON), context()).content).toContain(RCON_NAME);
  });

  it("asks no more repeats of a pattern than Alpine's grep takes, in any step", () => {
    const image = (more: Record<string, unknown>) =>
      DeployPlanSchema.parse({
        ...testPlan({ postgres: true }),
        cicd: { provider, branch: "main", ...CICD[provider] },
        ...more,
      });
    const agent = { enabled: true, dataDir: "d", allowedActions: ["status"], appDataPath: "/d" };
    const steps = [
      planOn(provider, false),
      planOn(provider, BERCON, { postgres: true }),
      planOn(provider, SATISFACTORY, { serverScript: "sfserver" }),
      image({}),
      image({ deploy: { ...testPlan().deploy, strategy: "recreate" }, gameServer: { agent } }),
    ].flatMap(stepsOf);
    const counts = steps.flatMap(({ script }) =>
      [...script.matchAll(/\{(\d*)(?:,(\d*))?\}/g)].flatMap(([, from, to]) => [
        Number(from ?? 0),
        Number(to ?? 0),
      ]),
    );
    // The agent token's own form is among them, so the patterns were found.
    expect(counts).toContain(128);
    // RE_DUP_MAX: BusyBox with musl refuses the whole pattern above it, whatever the value.
    expect(Math.max(...counts)).toBeLessThanOrEqual(255);
  });

  it.skipIf(!shWorks())("is a script sh reads", () => {
    for (const more of [{}, BERCON]) {
      for (const postgres of [false, true]) {
        const { script } = deployStep(planOn(provider, more, { postgres }));
        const checked = spawnSync("sh", ["-n"], { input: script, encoding: "utf8" });
        expect(checked.stderr).toBe("");
        expect(checked.status).toBe(0);
      }
    }
    const { script } = deployStep(planOn(provider, SATISFACTORY, { serverScript: "sfserver" }));
    expect(spawnSync("sh", ["-n"], { input: script }).status).toBe(0);
  });

  describe.skipIf(!runs)("run with a fake server", () => {
    it("replaces the old credentials, on standard input alone", () => {
      const token = gameToken();
      const done = deploy(planOn(provider), connection(provider, url, token));
      expect(done.status, done.output).toBe(0);
      expect(done.file).toBe(`${URL_NAME}=${url}\n${TOKEN_NAME}=${token}\n`);
      expect(done.mode).toBe(0o600);
      expect(done.calls).toContain("checked");
      expectUnseen(done, token);
    });

    it("keeps nothing of them in the environment of the tools beside a database", () => {
      const token = gameToken();
      const done = deploy(
        planOn(provider, {}, { postgres: true }),
        connection(provider, url, token),
      );
      expect(done.status, done.output).toBe(0);
      expect(done.calls).toContain("scp ");
      expect(done.file).toContain(token);
      expectUnseen(done, token);
    });

    it("leaves the agent waiting without a token, its old credentials removed", () => {
      const missing: Record<string, string>[] = single
        ? [{}, { [CONNECTION_NAME]: "  " }]
        : [{}, { [URL_NAME]: url }];
      for (const values of missing) {
        const done = deploy(planOn(provider), values);
        expect(done.status, done.output).toBe(0);
        expect(done.file).toBeUndefined();
        expect(done.output).toContain("Warning: The game's agent waits for a dashboard token.");
        expect(done.output).toContain(single ? CONNECTION_NAME : TOKEN_NAME);
        expect(done.calls).toContain("checked");
      }
    });

    it("stops on a value of another form, removes the old credentials and never shows it", () => {
      const token = gameToken();
      for (const [address, value] of [
        [url, token.slice(0, 40)],
        [url, `${token}'$(id)`],
        [url, `${token}\nOTHER=1`],
        [url, `${token}"; touch pwned; "`],
        [url, `x$(touch pwned)`],
        ["", token],
        ["ws://dashboard.example.com", token],
        ["wss://user@dashboard.example.com", token],
        [`${url}?a=$(id)`, token],
        [`${url}\nOPSCREW_GAME_AGENT_TOKEN=x`, token],
      ] as const) {
        const done = deploy(planOn(provider), connection(provider, address, value));
        expect(done.status, JSON.stringify([address, value])).toBe(1);
        expect(done.file).toBeUndefined();
        expect(done.output).toContain("so the agent's old credentials were removed");
        expect(done.output).not.toMatch(/uid=|dashboard\.example/);
        expect(done.calls).not.toContain("checked");
        expectUnseen(done, token.slice(0, 40), "pwned");
      }
    });

    it("fails when the agent's service isn't running, and says what to do", () => {
      const token = gameToken();
      const done = deploy(planOn(provider), connection(provider, url, token), { inactive: true });
      expect(done.status).toBe(1);
      expect(done.output).toContain("The game agent's service isn't running on the server.");
      expect(done.output).toContain("opscrew provision");
      expect(done.calls).not.toContain("checked");
      expectUnseen(done, token);
    });

    it("delivers RCON's password with them, and stops on another form of it", () => {
      const plan = planOn(provider, BERCON);
      const token = gameToken();
      const good = password();
      const values = connection(provider, url, token);
      const done = deploy(plan, { ...values, [RCON_NAME]: good });
      expect(done.status, done.output).toBe(0);
      expect(done.file).toBe(`${URL_NAME}=${url}\n${TOKEN_NAME}=${token}\n${RCON_NAME}=${good}\n`);
      expect(done.mode).toBe(0o600);
      expectUnseen(done, token, good);
      for (const bad of [
        undefined,
        good.slice(0, 23),
        `${good}\nOTHER=1`,
        `${good}\n${good}`,
        `${good}"`,
      ]) {
        const refused = deploy(plan, {
          ...values,
          ...(bad === undefined ? {} : { [RCON_NAME]: bad }),
        });
        expect(refused.status).toBe(1);
        expect(refused.output).toContain("isn't 24 to 128 letters and digits");
        expect(refused.file).toBeUndefined();
        expectUnseen(refused, token, good.slice(0, 23));
      }
      // Without the agent's token nothing is delivered, RCON's password neither.
      const waiting = deploy(plan, { [RCON_NAME]: good });
      expect(waiting.status, waiting.output).toBe(0);
      expect(waiting.file).toBeUndefined();
      expectUnseen(waiting, good);
    });

    it("runs without the token a game makes itself until it is stored", () => {
      const plan = planOn(provider, SATISFACTORY, { serverScript: "sfserver" });
      const token = gameToken();
      const values = connection(provider, url, token);
      const both = `${URL_NAME}=${url}\n${TOKEN_NAME}=${token}\n`;
      const waiting = deploy(plan, values);
      expect(waiting.status, waiting.output).toBe(0);
      expect(waiting.file).toBe(both);
      expect(waiting.output).toContain("The game's remote console waits for its token.");
      expect(waiting.output).toContain(
        provider === "gitlab-ci" ? "opscrew values set RCON_PASSWORD" : "asks for RCON_PASSWORD",
      );
      const made = `${Buffer.from('{"pl":"APIToken"}').toString("base64")}.${"AB12".repeat(32)}`;
      const done = deploy(plan, { ...values, [RCON_NAME]: made });
      expect(done.status, done.output).toBe(0);
      expect(done.file).toBe(`${both}${RCON_NAME}=${made}\n`);
      expectUnseen(done, token, made);
      const longest = `${"a".repeat(512)}.${"AB12".repeat(64)}`;
      expect(deploy(plan, { ...values, [RCON_NAME]: longest }).file).toBe(
        `${both}${RCON_NAME}=${longest}\n`,
      );
      for (const bad of [
        `${made}"$(id)`,
        `${longest}A`,
        `${"a".repeat(64)}.${"AB12".repeat(75)}`,
        `${"a".repeat(513)}.${"AB12".repeat(32)}`,
        `short.${"AB12".repeat(8)}`,
        "a".repeat(64),
      ]) {
        const refused = deploy(plan, { ...values, [RCON_NAME]: bad });
        expect(refused.status).toBe(1);
        expect(refused.output).toContain("doesn't look like one the game makes");
        expect(refused.file).toBeUndefined();
        expectUnseen(refused, token, bad);
      }
    });
  });
});

describe("what each platform needs of its own (#637)", () => {
  const staging = { environment: { name: "staging" } };

  it("reads the token and the password of the plan's environment, never another's", () => {
    for (const provider of ["gitlab-ci", "azure-pipelines", "forgejo-actions"] as const) {
      const { content } = renderWorkflow(planOn(provider, BERCON, staging), context());
      expect(content).toContain("OPSCREW_STAGING_GAME_AGENT_TOKEN");
      expect(content).toContain("OPSCREW_STAGING_GAME_RCON_PASSWORD");
      expect(content).toContain(URL_NAME);
      expect(content).not.toContain("OPSCREW_STAGING_GAME_AGENT_URL");
    }
  });

  it.skipIf(!runs)("takes staging's own values, and not prod's", () => {
    for (const provider of ["gitlab-ci", "azure-pipelines"] as const) {
      const plan = planOn(provider, BERCON, staging);
      const [token, prod, rcon] = [gameToken(), gameToken(), password()];
      const done = deploy(plan, {
        ...connection(provider, url, token, "OPSCREW_STAGING_"),
        [TOKEN_NAME]: prod,
        OPSCREW_STAGING_GAME_RCON_PASSWORD: rcon,
      });
      expect(done.status, done.output).toBe(0);
      expect(done.file).toBe(`${URL_NAME}=${url}\n${TOKEN_NAME}=${token}\n${RCON_NAME}=${rcon}\n`);
    }
  });

  it.skipIf(!runs)("reads GitLab's variables of type File too", () => {
    const token = gameToken();
    const values = { [URL_NAME]: url, [TOKEN_NAME]: "@FILE@" };
    const done = deploy(planOn("gitlab-ci"), values, { file: token });
    expect(done.status, done.output).toBe(0);
    expect(done.file).toBe(`${URL_NAME}=${url}\n${TOKEN_NAME}=${token}\n`);
    expectUnseen(done, token);
  });

  it.skipIf(!runs)(
    "writes them on the server itself from a GitLab Runner there, with no ssh",
    () => {
      const plan = planOn("gitlab-ci", BERCON, { environment: { runner: "server" } });
      const [token, rcon] = [gameToken(), password()];
      const values = { ...connection("gitlab-ci", url, token), [RCON_NAME]: rcon };
      const done = deploy(plan, values);
      expect(done.status, done.output).toBe(0);
      expect(done.file).toBe(`${URL_NAME}=${url}\n${TOKEN_NAME}=${token}\n${RCON_NAME}=${rcon}\n`);
      expect(done.calls).toBe("systemctl is-active --quiet opscrew-game-agent-bot.service\n");
      expectUnseen(done, token, rcon);
      expect(deploy(plan, values, { inactive: true }).status).toBe(1);
    },
  );

  it("maps every variable into Azure's step, whatever its kind", () => {
    const { env } = deployStep(planOn("azure-pipelines", BERCON));
    for (const name of [URL_NAME, TOKEN_NAME, RCON_NAME]) expect(env[name]).toBe(`$(${name})`);
  });

  it("reads Bitbucket's one variable, and neither of the two", () => {
    const { script } = deployStep(planOn("bitbucket-pipelines", BERCON));
    expect(script).toContain(`\${${CONNECTION_NAME}:-}`);
    expect(script).not.toMatch(/\$\{OPSCREW_GAME_AGENT_(URL|TOKEN)/);
  });

  it("runs GitHub's own step on Forgejo and Gitea", () => {
    const stepOf = (provider: Provider | "github-actions") => {
      const [doc] = parseAllDocuments(renderWorkflow(planOn(provider, BERCON), context()).content);
      return doc
        ?.toJS()
        .jobs.deploy.steps.find((step: { name?: string }) => step.name?.includes("game agent"));
    };
    const github = stepOf("github-actions");
    expect(github.env[TOKEN_NAME]).toBe(`\${{ secrets.${TOKEN_NAME} }}`);
    for (const provider of ["forgejo-actions", "gitea-actions"] as const) {
      expect(stepOf(provider).run).toBe(github.run);
      expect(Object.keys(stepOf(provider).env)).toEqual(Object.keys(github.env));
    }
  });

  it("says in the approval where the values go, except on GitHub, whose text stays", () => {
    const note = (provider: Provider | "github-actions") =>
      gameAgentApprovalNote(planOn(provider)) ?? "";
    expect(note("github-actions")).not.toContain("until then the agent waits");
    expect(note("bitbucket-pipelines")).toContain(`the secured variable ${CONNECTION_NAME}`);
    expect(note("azure-pipelines")).toContain(`${URL_NAME} and ${TOKEN_NAME} (secret)`);
    expect(note("gitlab-ci")).toContain(`${TOKEN_NAME} (masked) on GitLab`);
    expect(note("gitea-actions")).toContain(`Actions secret ${TOKEN_NAME}`);
  });

  it("refuses RCON on Bitbucket only where a password someone chose would work from outside", () => {
    const source = (port: number) => ({
      ...BACKUP,
      console: "rcon",
      rcon: { port, passwordVar: "RCON_PASSWORD", protocol: "source" },
    });
    const refused = [
      ["csserver", { ...source(2001), rcon: { ...source(2001).rcon, protocol: "goldsrc" } }],
      // Its RCON is on TCP, and the password works over UDP on the players' port too.
      ["cod4server", source(2001)],
      ["arkserver", source(27020)],
      ["pwserver", source(25575)],
    ] as const;
    for (const [serverScript, more] of refused) {
      const on = (provider: Provider) => planOn(provider, more, { serverScript });
      expect(() => checkGameServerAgent(on("bitbucket-pipelines")), serverScript).toThrow(
        /on Bitbucket: .*replace the password for that run/,
      );
      expect(() => checkGameServerAgent(on("gitlab-ci")), serverScript).not.toThrow(/Bitbucket/);
    }
    // RCON only the server reaches, and a token only the game can make.
    const allowed = [
      planOn("bitbucket-pipelines", BERCON),
      planOn("bitbucket-pipelines", SATISFACTORY, { serverScript: "sfserver" }),
      planOn("bitbucket-pipelines", {}, { serverScript: "arkserver" }),
    ];
    for (const plan of allowed) expect(() => checkGameServerAgent(plan)).not.toThrow();
  });
});
