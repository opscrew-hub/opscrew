// biome-ignore-all lint/suspicious/noTemplateCurlyInString: shell and Azure Pipelines syntax, not JavaScript templates.
// #589: GitLab CI, Azure Pipelines and Bitbucket Pipelines deliver a container game's agent its
// address, its token and its folders before Compose starts, as GitHub's deploy does.
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fakeSecret } from "@opscrew/core/testing";
import { type DeployPlan, DeployPlanSchema } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { parseAllDocuments } from "yaml";
import { testContext, testPlan } from "../__fixtures__/plans";
import type { RuntimeContext } from "../runtime";
import { runSh, shWorks, write } from "./__fixtures__/sh";
import { gameAgentRemoval } from "./game-agent";
import { deploySecretName, renderWorkflow } from "./index";

const URL_NAME = "OPSCREW_GAME_AGENT_URL";
const TOKEN_NAME = "OPSCREW_GAME_AGENT_TOKEN";
const AGENT = {
  enabled: true,
  dataDir: "d",
  allowedActions: ["status", "start", "stop"],
  appDataPath: "/game-data",
};
const CICD = {
  "gitlab-ci": { registry: "gitlab-registry" },
  "azure-pipelines": { registry: "acr", registryHost: "acmeshop.azurecr.io" },
  "bitbucket-pipelines": { registry: "bitbucket-packages" },
} as const;
type Provider = keyof typeof CICD;
const PROVIDERS = Object.keys(CICD) as Provider[];
const context = (): RuntimeContext => ({
  ...testContext(),
  pinnedTarget: { host: "198.51.100.10", knownHosts: "198.51.100.10 ssh-ed25519 AAAATestKey" },
});

/** The app `shop` on `provider`, with `gameServer` when given; staging's with `environment`. */
function planOn(
  provider: Provider,
  gameServer?: Record<string, unknown>,
  environment?: Record<string, unknown>,
): DeployPlan {
  const base = testPlan();
  return DeployPlanSchema.parse({
    ...base,
    deploy: { ...base.deploy, strategy: "recreate" },
    ...(gameServer === undefined ? {} : { gameServer }),
    ...(environment === undefined
      ? {}
      : { environment, app: { ...base.app, name: `${base.app.name}-staging` } }),
    cicd: { provider, branch: "main", ...CICD[provider] },
  });
}

/** The deploy's and the rollback's scripts of `plan`: those that upload to the server. */
function uploads(plan: DeployPlan, ctx = context()): string[] {
  const scripts: string[] = [];
  const visit = (node: unknown): void => {
    if (typeof node !== "object" || node === null) return;
    for (const [key, value] of Object.entries(node)) {
      if (key === "script" && value !== undefined) {
        scripts.push(Array.isArray(value) ? value.join("\n") : String(value));
      } else visit(value);
    }
  };
  for (const doc of parseAllDocuments(renderWorkflow(plan, ctx).content)) visit(doc.toJS());
  const found = scripts.filter((script) => script.includes("OPSCREW_SWITCH_EOF"));
  expect(found).toHaveLength(2);
  return found;
}

/** The lines of `script` that write the agent's file and prepare its folders. */
const agentLines = (script: string) =>
  script
    .split("\n")
    .filter(
      (line) =>
        /cat > \S*\/game-agent\.env/.test(line) || line.includes("touch game-agent.audit.jsonl"),
    );

describe.each(PROVIDERS)("a container game's agent from %s (#589)", (provider) => {
  it("gets its file, folders, audit file and ids before the start script, in a deploy and a rollback", () => {
    for (const script of uploads(planOn(provider, { agent: AGENT }))) {
      const start = script.indexOf("START_SCRIPT_TMP=");
      for (const part of [
        "umask 077 && cat > /srv/apps/shop/game-agent.env",
        "mkdir -p game-data/d",
        "touch game-agent.audit.jsonl && chmod 0640 game-agent.audit.jsonl",
        "OPSCREW_DEPLOY_UID=%s",
      ]) {
        const at = script.indexOf(part);
        expect(at, part).toBeGreaterThan(-1);
        expect(at, part).toBeLessThan(start);
      }
      expect(script).toContain("--force-recreate opscrew-game-agent");
    }
  });

  // Bitbucket deploys production only, so far.
  it.skipIf(provider === "bitbucket-pipelines")(
    "reads the token of the plan's environment, never another's",
    () => {
      const staging = planOn(provider, { agent: AGENT }, { name: "staging" });
      const token = deploySecretName(staging, TOKEN_NAME);
      expect(token).toBe("OPSCREW_STAGING_GAME_AGENT_TOKEN");
      for (const script of uploads(staging)) {
        expect(script).toContain(`\${${token}:-}`);
        expect(script).not.toContain(`\${${TOKEN_NAME}:-}`);
        expect(script).toContain(`\${${URL_NAME}:-}`);
      }
    },
  );

  it("goes away when the plan turns it off or drops the game, and stays out of every other plan", () => {
    const off = uploads(planOn(provider, { agent: { ...AGENT, enabled: false } }));
    const dropped = uploads(planOn(provider), { ...context(), gameAgent: "removed" });
    for (const script of [...off, ...dropped]) {
      for (const line of gameAgentRemoval("shop")) {
        // Azure's text holds no `$(name)`, but nothing here is one.
        expect(script).toContain(line);
      }
      expect(script).not.toContain(TOKEN_NAME);
    }
    expect(renderWorkflow(planOn(provider), context()).content).not.toMatch(
      /game-agent|GAME_AGENT/,
    );
  });

  describe.skipIf(!shWorks() || process.platform === "win32")("on a fake server", () => {
    /** Runs the agent's lines of the deploy with `env`; what they left on the "server". */
    const deliver = (plan: DeployPlan, env: Record<string, string>) => {
      const work = mkdtempSync(join(tmpdir(), "opscrew-agent-pipeline-"));
      try {
        write(`${work}/bin/ssh`, "");
        write(`${work}/srv/apps/shop/.env`, "APP_IMAGE=kept\nOPSCREW_DEPLOY_UID=7\n");
        write(`${work}/file`, `${env.FILE ?? ""}\r\n`);
        const [script = ""] = uploads(plan);
        // The variables Azure left as its macro are emptied before anything reads them.
        const emptied = script.split("\n").filter((line) => line.includes(" in '$('*) "));
        const lines = [...emptied, ...agentLines(script)].map((line) =>
          line.replaceAll("/srv/apps/", `${work}/srv/apps/`),
        );
        const result = runSh(
          [
            "set -eu",
            "SSH_OPTS= DEPLOY_HOST=server",
            `ssh() { shift; echo "ssh $*" >> "$WORK/calls.log"; sh -c "$*"; }`,
            ...lines,
          ],
          [],
          Object.fromEntries(
            Object.entries({ ...env, WORK: work }).map(([k, v]) => [
              k,
              v.replace("@FILE@", `${work}/file`),
            ]),
          ),
        );
        expect(result.status, result.output).toBe(0);
        const app = `${work}/srv/apps/shop`;
        return {
          output: result.output,
          calls: readFileSync(`${work}/calls.log`, "utf8"),
          file: readFileSync(`${app}/game-agent.env`, "utf8"),
          mode: statSync(`${app}/game-agent.env`).mode & 0o777,
          env: readFileSync(`${app}/.env`, "utf8"),
          data: statSync(`${app}/game-data/d`).isDirectory(),
          audit: statSync(`${app}/game-agent.audit.jsonl`),
        };
      } finally {
        rmSync(work, { recursive: true, force: true });
      }
    };
    const url = "wss://dashboard.example.com/game-agent";

    it("holds the values, from a variable or a file, and no call or output shows the token", () => {
      const token = fakeSecret("hcloud-token");
      const plan = planOn(provider, { agent: AGENT });
      for (const env of [{ [TOKEN_NAME]: token }, { [TOKEN_NAME]: "@FILE@", FILE: token }]) {
        const done = deliver(plan, { [URL_NAME]: url, ...env } as Record<string, string>);
        expect(done.file).toBe(`${URL_NAME}=${url}\n${TOKEN_NAME}=${token}\n`);
        expect(done.mode).toBe(0o600);
        expect(done.calls + done.output).not.toContain(token);
        expect(done.env).toMatch(
          /^APP_IMAGE=kept\nOPSCREW_DEPLOY_UID=\d+\nOPSCREW_DEPLOY_GID=\d+\n$/,
        );
        expect(done.data).toBe(true);
        expect(done.audit.isFile()).toBe(true);
      }
    });

    it("is empty without the variables, so that the agent stands by", () => {
      // Azure passes a variable its group doesn't have as the macro itself.
      const unset: Record<string, string> =
        provider === "azure-pipelines"
          ? { [URL_NAME]: `$(${URL_NAME})`, [TOKEN_NAME]: `$(${TOKEN_NAME})` }
          : {};
      const done = deliver(planOn(provider, { agent: AGENT }), unset);
      expect(done.file).toBe(`${URL_NAME}=\n${TOKEN_NAME}=\n`);
    });
  });
});

describe("what each platform needs of its own (#589)", () => {
  it("maps both variables into Azure's deploy and rollback steps, whatever their kind, and no other step", () => {
    const plan = planOn("azure-pipelines", { agent: AGENT }, { name: "staging" });
    const token = deploySecretName(plan, TOKEN_NAME);
    const envs: Record<string, string>[] = [];
    const visit = (node: unknown): void => {
      if (typeof node !== "object" || node === null) return;
      if ("script" in node && "env" in node) envs.push(node.env as Record<string, string>);
      for (const value of Object.values(node)) visit(value);
    };
    for (const doc of parseAllDocuments(renderWorkflow(plan, context()).content)) visit(doc.toJS());
    const mapped = envs.filter((env) => token in env || URL_NAME in env);
    expect(mapped).toHaveLength(2);
    for (const env of mapped) {
      expect(env).toMatchObject({ [token]: `$(${token})`, [URL_NAME]: `$(${URL_NAME})` });
    }
  });

  it("writes them on the server itself from a GitLab Runner there, with no ssh", () => {
    const plan = planOn("gitlab-ci", { agent: AGENT }, { name: "staging", runner: "server" });
    for (const script of uploads(plan)) {
      const lines = agentLines(script);
      expect(lines).toHaveLength(2);
      for (const line of lines) expect(line).not.toMatch(/\bssh\b/);
      expect(lines.join("\n")).toContain(
        "| ( umask 077 && cat > /srv/apps/shop-staging/game-agent.env )",
      );
    }
  });
});
