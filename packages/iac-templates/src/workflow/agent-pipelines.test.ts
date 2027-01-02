// biome-ignore-all lint/suspicious/noTemplateCurlyInString: shell and pipeline syntax, not JavaScript templates.
// #667: OpsCrew's agent for the dashboard, deployed by the pipelines of the other Git hosts.
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fakeSecret } from "@opscrew/core/testing";
import { type DeployPlan, DeployPlanSchema } from "@opscrew/plan-schema";
import { describe, expect, it, vi } from "vitest";
import { parseAllDocuments } from "yaml";
import { testContext, testPlan } from "../__fixtures__/plans";
import type { RuntimeContext } from "../runtime";
import type { RenderContext } from "../types";
import { workflowWithScripts } from "./__fixtures__/deploy-scripts";
import { nativePlan } from "./__fixtures__/native-servers";
import { fakeBin, runSh, shWorks, write } from "./__fixtures__/sh";
import { agentRemoval, agentSecret, agentVariables } from "./agent";
import { renderWorkflow } from "./index";
import { linuxGsmCheckScript } from "./linuxgsm";

// The bundle's stub is empty, and the renderer refuses an empty script.
vi.mock("@opscrew/server-agent", () => ({
  AGENT_SCRIPT: "// OpsCrew's agent (test bundle)\n",
  AGENT_VERSION: "1.0.0",
}));

const URL_NAME = "OPSCREW_AGENT_URL";
const TOKEN_NAME = "OPSCREW_AGENT_TOKEN";
/** Bitbucket's one variable: the address, a space and the token. */
const CONNECTION_NAME = "OPSCREW_AGENT_CONNECTION";
const CICD = {
  "gitlab-ci": { registry: "gitlab-registry" },
  "azure-pipelines": { registry: "acr", registryHost: "acmeshop.azurecr.io" },
  "bitbucket-pipelines": { registry: "bitbucket-packages" },
  "forgejo-actions": { registry: "forgejo-registry" },
  "gitea-actions": { registry: "gitea-registry" },
} as const;
type Provider = keyof typeof CICD;
/** Those whose deploy is a POSIX sh script, and the variable with their run's id. */
const RUN_ID = {
  "gitlab-ci": "CI_PIPELINE_ID",
  "azure-pipelines": "BUILD_BUILDID",
  "bitbucket-pipelines": "BITBUCKET_BUILD_NUMBER",
} as const;
type Pipeline = keyof typeof RUN_ID;
const PIPELINES = Object.keys(RUN_ID) as Pipeline[];

const context = (serverAgent?: RenderContext["serverAgent"]): RuntimeContext => ({
  ...testContext({ serverAgent }),
  pinnedTarget: { host: "198.51.100.10", knownHosts: "198.51.100.10 ssh-ed25519 AAAATestKey" },
});

function planOn(provider: Provider, environment?: Record<string, unknown>): DeployPlan {
  const base = testPlan();
  return DeployPlanSchema.parse({
    ...base,
    ...(environment === undefined
      ? {}
      : { environment, app: { ...base.app, name: `${base.app.name}-staging` } }),
    cicd: { provider, branch: "main", ...CICD[provider] },
  });
}

/** Every `script` of the rendered pipeline. */
function scripts(plan: DeployPlan, ctx: RuntimeContext): string[] {
  const found: string[] = [];
  const visit = (node: unknown): void => {
    if (typeof node !== "object" || node === null) return;
    for (const [key, value] of Object.entries(node)) {
      if (key === "script" && value !== undefined) {
        found.push(Array.isArray(value) ? value.join("\n") : String(value));
      } else visit(value);
    }
  };
  for (const doc of parseAllDocuments(renderWorkflow(plan, ctx).content)) visit(doc.toJS());
  return found;
}

/** The deploy's and the rollback's scripts: those that upload to the server. */
function uploads(plan: DeployPlan, serverAgent?: RenderContext["serverAgent"]): string[] {
  const found = scripts(plan, context(serverAgent)).filter((s) => s.includes("OPSCREW_SWITCH_EOF"));
  expect(found).toHaveLength(2);
  return found;
}

describe("where the agent's address and token are, by Git host (#667)", () => {
  it("are the address's variable and the environment's token, or Bitbucket's one variable", () => {
    for (const provider of Object.keys(CICD) as Provider[]) {
      const one = provider === "bitbucket-pipelines";
      const prod = planOn(provider);
      expect(agentVariables(prod)).toEqual(one ? [CONNECTION_NAME] : [URL_NAME, TOKEN_NAME]);
      expect(agentSecret(prod)).toBe(one ? CONNECTION_NAME : TOKEN_NAME);
      // Bitbucket deploys production alone.
      if (one) continue;
      expect(agentVariables(planOn(provider, { name: "staging" }))).toEqual([
        URL_NAME,
        "OPSCREW_STAGING_AGENT_TOKEN",
      ]);
    }
  });
});

describe.each(["forgejo-actions", "gitea-actions"] as const)("the agent from %s (#667)", (host) => {
  it("is GitHub's, from the repository's variable and secret", () => {
    const { content } = workflowWithScripts(planOn(host), context("on"));
    expect(content).toContain(`${URL_NAME}: \${{ vars.${URL_NAME} }}`);
    expect(content).toContain(`${TOKEN_NAME}: \${{ secrets.${TOKEN_NAME} }}`);
    expect(content).toContain("umask 077 && cat > /srv/apps/shop/.upload/agent.env");
    expect(content).toContain('env OPSCREW_RUN_ID="$GITHUB_RUN_ID" sh -s');
    expect(content).toContain("--force-recreate opscrew-agent-proxy opscrew-agent");
    expect(workflowWithScripts(planOn(host), context()).content).not.toMatch(
      /agent\.env|OPSCREW_AGENT/,
    );
  });
});

describe.each(PIPELINES)("the agent from %s (#667)", (provider) => {
  const oneVariable = provider === "bitbucket-pipelines";
  const runId = RUN_ID[provider];

  it("gets its files, token file, ids and progress before the start script, in a deploy and a rollback", () => {
    for (const script of uploads(planOn(provider), "on")) {
      const start = script.indexOf("START_SCRIPT_TMP=");
      for (const part of [
        "opscrew/runtime/agent",
        "umask 077 && cat > /srv/apps/shop/.upload/agent.env",
        "OPSCREW_DEPLOY_UID=%s",
        "> .deploy-progress",
        'grep -qs "^APP_IMAGE=" .env',
        `safe_word ${runId} "\${${runId}:-}"`,
      ]) {
        const at = script.indexOf(part);
        expect(at, part).toBeGreaterThan(-1);
        expect(at, part).toBeLessThan(start);
      }
      expect(script).toContain(`env OPSCREW_RUN_ID="$${runId}" sh -s -- `);
      expect(script).toContain("progress switch running");
      expect(script).toContain("--force-recreate opscrew-agent-proxy opscrew-agent");
      // The script the controllers run again on the server has no pipeline's id there.
      expect(script).toContain('\n: "${OPSCREW_RUN_ID:=0}"\n');
      expect(script).not.toContain("GITHUB_RUN_ID");
    }
  });

  it("goes with its files when removed, and leaves every plan without it as it was", () => {
    const plan = planOn(provider);
    for (const script of uploads(plan, "removed")) {
      for (const line of agentRemoval("shop")) expect(script).toContain(line);
      expect(script).not.toMatch(/OPSCREW_AGENT_|OPSCREW_RUN_ID/);
    }
    for (const script of uploads(plan)) {
      expect(script).not.toMatch(/agent\.env|opscrew-agent|OPSCREW_AGENT_|OPSCREW_RUN_ID/);
      expect(script).not.toContain("deploy-progress");
      expect(script).toContain('if grep -qs "^APP_IMAGE=" .env; then cp .env .env.previous');
    }
  });

  it("runs beside a bare-metal game, and is removed there too", () => {
    const native = DeployPlanSchema.parse({
      ...nativePlan(),
      cicd: { provider, branch: "main", ...CICD[provider] },
    });
    const check = (serverAgent?: RenderContext["serverAgent"]) => {
      const [script = "", ...more] = scripts(native, context(serverAgent)).filter((s) =>
        s.includes("OPSCREW_NATIVE"),
      );
      expect(more).toEqual([]);
      return script;
    };
    const app = native.app.name;
    expect(check("on")).toContain(`umask 077 && cat > /srv/apps/${app}/.upload/agent.env`);
    // The agent's two alone: only their own `up`, whose failure warns.
    expect(check("on")).not.toMatch(/docker compose up -d(?! --no-deps)/);
    expect(check("on")).toContain("--force-recreate opscrew-agent-proxy opscrew-agent");
    expect(check("on")).toMatch(/\nprogress switch done\nOPSCREW_NATIVE/);
    for (const line of agentRemoval(app)) expect(check("removed")).toContain(line);
    expect(check()).not.toMatch(/agent\.env|opscrew-agent-proxy|OPSCREW_AGENT_/);
  });

  describe.skipIf(!shWorks() || process.platform === "win32")("on a fake server", () => {
    /** Runs the agent's lines of the deploy with `env`; what they left on the "server". */
    const deliver = (env: Record<string, string>) => {
      const work = mkdtempSync(join(tmpdir(), "opscrew-dashboard-agent-"));
      try {
        write(`${work}/bin/ssh`, "");
        write(`${work}/srv/apps/shop/.env`, "APP_IMAGE=kept\nOPSCREW_DEPLOY_UID=7\n");
        const [script = ""] = uploads(planOn(provider), "on");
        const lines = script.split("\n");
        // The variables Azure left as its macro are emptied before anything reads them.
        const emptied = lines.filter((line) => line.includes(" in '$('*) "));
        // Bitbucket's look at its one variable.
        const from = script.indexOf(`_dashboard="$(`);
        const look = from < 0 ? [] : [script.slice(from, script.indexOf("\nfi\n", from) + 3)];
        const written = lines.filter(
          (line) => /cat > \S*\/agent\.env/.test(line) || line.includes("upload\\trunning"),
        );
        expect(written).toHaveLength(2);
        const result = runSh(
          [
            "set -eu",
            "SSH_OPTS= DEPLOY_HOST=server",
            "upload_failed() { exit 1; }",
            'mkdir "$WORK/srv/apps/shop/.upload"',
            `ssh() { shift; echo "ssh $*" >> "$WORK/calls.log"; sh -c "$*"; }`,
            ...[...emptied, ...look, ...written].map((line) =>
              line.replaceAll("/srv/apps/", `${work}/srv/apps/`),
            ),
          ],
          [],
          { ...env, [runId]: "4242", WORK: work },
        );
        expect(result.status, result.output).toBe(0);
        const app = `${work}/srv/apps/shop`;
        return {
          output: result.output,
          calls: readFileSync(`${work}/calls.log`, "utf8"),
          file: readFileSync(`${app}/.upload/agent.env`, "utf8"),
          mode: statSync(`${app}/.upload/agent.env`).mode & 0o777,
          env: readFileSync(`${app}/.env`, "utf8"),
          progress: readFileSync(`${app}/.deploy-progress`, "utf8"),
        };
      } finally {
        rmSync(work, { recursive: true, force: true });
      }
    };
    const url = "wss://dashboard.example.com/agent";

    it("writes the address, the token and the run's id, and shows the token nowhere", () => {
      const token = fakeSecret("generic-password", "agent-token");
      const values = oneVariable ? [`${url} ${token}`, `  ${url}\r\n${token}\n`] : [`${token}\r\n`];
      for (const value of values) {
        const done = deliver(
          oneVariable
            ? { [CONNECTION_NAME]: value, [URL_NAME]: "wss://other.example.com" }
            : { [URL_NAME]: url, [TOKEN_NAME]: value },
        );
        expect(done.file).toBe(`${URL_NAME}=${url}\n${TOKEN_NAME}=${token}\n`);
        expect(done.mode).toBe(0o600);
        expect(done.calls + done.output).not.toContain(token);
        expect(done.env).toMatch(
          /^APP_IMAGE=kept\nOPSCREW_DEPLOY_UID=\d+\nOPSCREW_DEPLOY_GID=\d+\n$/,
        );
        expect(done.progress).toMatch(/^4242\tupload\trunning\t\d{4}-\d\d-\d\dT[\d:]{8}Z\n$/);
      }
    });

    it.runIf(oneVariable)("goes on without the agent on a value of another form, unshown", () => {
      const token = fakeSecret("generic-password", "agent-token");
      for (const value of [
        url,
        token,
        `${token} ${url}`,
        `ws://dashboard.example.com ${token}`,
        `wss://user:pass@dashboard.example.com ${token}`,
        `${url} ${token} more`,
      ]) {
        const done = deliver({ [CONNECTION_NAME]: value });
        expect(done.output).toContain(`Warning: The variable ${CONNECTION_NAME} doesn't hold`);
        expect(done.file).toBe(`${URL_NAME}=\n${TOKEN_NAME}=\n`);
        expect(done.output + done.calls).not.toContain(token);
        expect(done.output + done.calls).not.toContain("dashboard.example.com");
        expect(done.progress).toMatch(/^4242\tupload\trunning\t/);
      }
    });
  });
});

describe.skipIf(!shWorks() || process.platform === "win32")(
  "a bare-metal game's deploy with the agent, on a fake server (#667)",
  () => {
    /**
     * Runs the script on GitHub's workflow and the pipelines alike, after an upload of run 4242.
     * `fails` is the call that fails: the services' `up`, the agent's, or the game's check.
     */
    const run = (postgres: boolean, fails?: "services" | "agent" | "game") => {
      const work = mkdtempSync(join(tmpdir(), "opscrew-native-agent-"));
      try {
        const plan = nativePlan("own", { postgres });
        const app = `${work}/srv/apps/${plan.app.name}`;
        write(`${app}/.deploy-progress`, "4242\tupload\trunning\t2026-10-11T12:00:00Z\n");
        fakeBin(work, {
          docker: [
            "#!/bin/sh",
            'echo "$*" >> "$WORK/docker.log"',
            'case "$*" in',
            `  "compose config --services") printf '%s\\n' ${postgres ? "db " : ""}opscrew-agent opscrew-agent-proxy ;;`,
            '  *--force-recreate*) [ "$FAILS" != agent ] ;;',
            '  "compose up -d"*) [ "$FAILS" != services ] ;;',
            "esac",
          ].join("\n"),
          systemctl: '#!/bin/sh\nif [ "$1" = show ]; then echo 3; else [ "$FAILS" != game ]; fi',
          crontab: "#!/bin/sh\n:",
        });
        const script = linuxGsmCheckScript(plan, true, {
          snapshotsUploaded: true,
          serverAgent: "on",
        });
        const { status, output } = runSh(
          script.map((line) => line.replaceAll("/srv/apps", `${work}/srv/apps`)),
          [],
          { WORK: work, FAILS: fails ?? "" },
        );
        const lines = readFileSync(`${app}/.deploy-progress`, "utf8").trim().split("\n");
        return {
          status,
          output,
          docker: readFileSync(`${work}/docker.log`, "utf8"),
          progress: lines.map((line) => line.split("\t").slice(0, 3).join(" ")),
        };
      } finally {
        rmSync(work, { recursive: true, force: true });
      }
    };

    it("starts the agent apart from the services, and its last line ends the deploy", () => {
      for (const postgres of [false, true]) {
        const done = run(postgres);
        expect(done.status, done.output).toBe(0);
        const ups = done.docker.split("\n").filter((line) => line.startsWith("compose up"));
        expect(ups).toEqual([
          ...(postgres ? ["compose up -d db"] : []),
          "compose up -d --no-deps --force-recreate opscrew-agent-proxy opscrew-agent",
        ]);
        expect(done.progress).toEqual([
          "4242 upload running",
          "4242 upload done",
          "4242 start running",
          "4242 start done",
          "4242 switch running",
          "4242 switch done",
        ]);
      }
    });

    it("only warns when the agent doesn't start", () => {
      const done = run(true, "agent");
      expect(done.status, done.output).toBe(0);
      expect(done.output).toContain("The deploy goes on, but OpsCrew's agent for the dashboard");
      expect(done.progress.at(-1)).toBe("4242 switch done");
    });

    it("ends the deploy as failed when a service or the game's check fails", () => {
      const services = run(true, "services");
      expect(services.status).toBe(1);
      expect(services.progress.at(-1)).toBe("4242 start failed");
      const game = run(true, "game");
      expect(game.status).toBe(1);
      expect(game.output).toContain("Could not confirm live tasks");
      expect(game.docker).toContain("--force-recreate");
      expect(game.progress.at(-1)).toBe("4242 switch failed");
    });
  },
);

describe("what each host needs of its own (#667)", () => {
  it("reads one variable on Bitbucket, before anything reaches the server", () => {
    for (const script of uploads(planOn("bitbucket-pipelines"), "on")) {
      const look = script.indexOf(CONNECTION_NAME);
      expect(look).toBeGreaterThan(-1);
      expect(look).toBeLessThan(script.search(/^ssh |\| ssh |docker login/m));
      expect(script).not.toMatch(/\$\{OPSCREW_AGENT_(URL|TOKEN)/);
    }
  });

  it("maps both variables into Azure's deploy and rollback steps alone", () => {
    const plan = planOn("azure-pipelines", { name: "staging" });
    const token = "OPSCREW_STAGING_AGENT_TOKEN";
    const envs: Record<string, string>[] = [];
    const visit = (node: unknown): void => {
      if (typeof node !== "object" || node === null) return;
      if ("script" in node && "env" in node) envs.push(node.env as Record<string, string>);
      for (const value of Object.values(node)) visit(value);
    };
    for (const doc of parseAllDocuments(renderWorkflow(plan, context("on")).content)) {
      visit(doc.toJS());
    }
    const mapped = envs.filter((env) => token in env || URL_NAME in env);
    expect(mapped).toHaveLength(2);
    for (const env of mapped) {
      expect(env).toMatchObject({ [token]: `$(${token})`, [URL_NAME]: `$(${URL_NAME})` });
    }
  });

  it("writes on the server itself from a GitLab Runner there, with no ssh", () => {
    const plan = planOn("gitlab-ci", { name: "staging", runner: "server" });
    for (const script of uploads(plan, "on")) {
      expect(script).toContain("| ( umask 077 && cat > /srv/apps/shop-staging/.upload/agent.env )");
      expect(script).toContain('\nenv OPSCREW_RUN_ID="$CI_PIPELINE_ID" sh -s -- ');
      expect(script).not.toMatch(/^ssh |\| ssh /m);
    }
  });
});
