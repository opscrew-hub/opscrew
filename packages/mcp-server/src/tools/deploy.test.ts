import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/client";
import type {
  CallToolResult,
  ElicitRequestFormParams,
  ElicitResult,
} from "@modelcontextprotocol/server";
import { InMemoryTransport, McpServer } from "@modelcontextprotocol/server";
import {
  allocateNetwork,
  describeLocalPlan,
  hostPlanFile,
  type LaterPlan,
  type LocalPlan,
  localPlanFile,
  localPlanHash,
  PlanRefusedError,
  PostgresRecoveryError,
  type ProvisionResult,
  type ProvisionServices,
  runProvision,
} from "@opscrew/agents";
import {
  createProject as createGitProject,
  FAKE_SOPS,
  FakeEngine,
  FakeGitHub,
  FakeSops,
  forbiddenFetch,
  mailPlan,
  projectRunner,
  readyRemote,
  releasedPlan,
  SERVER_IPV4,
  testKeyMaker,
  testPlan,
  writeStagingPlan,
} from "@opscrew/agents/testing";
import type { FetchLike, RemoteExec, ResourceChange } from "@opscrew/contracts";
import {
  AGE_IDENTITY_LINE,
  ageKeyKind,
  agePostQuantumAvailable,
  claimLocalState,
  findExecutable,
  OpsCrewError,
  resolveProjectPaths,
} from "@opscrew/core";
import { fakeSecret } from "@opscrew/core/testing";
import { DeployPlanSchema, readArtifact, writeArtifact } from "@opscrew/plan-schema";
import { defaultScanners } from "@opscrew/secops";
import { afterEach, describe, expect, it } from "vitest";
import { resolveMcpDeps } from "../deps";
import { auditText } from "./__fixtures__/audit";
import { type DeployToolOptions, registerDeployTools } from "./deploy";
import { approvalMessage } from "./elicitation";

const STRIPE = fakeSecret("stripe-live-key");
const HCLOUD = fakeSecret("hcloud-token");
const PR_URL = "https://github.com/acme/shop/pull/7";

const change = (name: string, type: string, action: ResourceChange["action"]): ResourceChange => ({
  address: `module.server.${type}.${name}`,
  type,
  name,
  provider: "registry.opentofu.org/hetznercloud/hcloud",
  action,
});

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.();
});

async function tempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), prefix));
  cleanups.push(() => rm(dir, { recursive: true, force: true, maxRetries: 3 }));
  return dir;
}

/** The shared git project with the user's env file (`production.env`) next to it. */
async function createProject(plan = testPlan()) {
  const project = await createGitProject(plan);
  await writeFile(path.join(project.root, "production.env"), `STRIPE_SECRET_KEY=${STRIPE}\n`);
  return project;
}

// ---------------------------------------------------------------------------------------------
// Harness
// ---------------------------------------------------------------------------------------------

type Answer = (params: ElicitRequestFormParams) => ElicitResult;

interface HarnessOptions {
  /** Answers elicitation requests; omit for a client without elicitation support. */
  elicit?: Answer;
  /** Extra env (for example `OPSCREW_APP_ENV_FILE`). */
  env?: Record<string, string | undefined>;
  plan?: ReturnType<typeof testPlan>;
  engine?: FakeEngine;
  tools?: Omit<DeployToolOptions, "provisionServices">;
  /** Answers `OPSCREW_SOPS_BIN=fake-sops` for the recovery copy. */
  sops?: FakeSops;
}

const textOf = (result: CallToolResult) =>
  result.content.map((c) => (c.type === "text" ? c.text : "")).join("\n");

// biome-ignore lint/suspicious/noExplicitAny: structured content is loosely typed JSON.
const dataOf = (result: CallToolResult) => result.structuredContent as Record<string, any>;

async function connect(options: HarnessOptions = {}) {
  const project = await createProject(options.plan);
  const home = await tempDir("opscrew-mcp-deploy-home-");
  const engine = options.engine ?? new FakeEngine();
  const github = new FakeGitHub();
  const services: ProvisionServices = {
    engine: async () => engine,
    provider: { configured: true, verify: async () => ({ ok: true, message: "ok" }) },
    github,
    tcpConnect: async () => true,
    remote: readyRemote,
    sleep: async () => undefined,
  };
  const env: Record<string, string | undefined> = {
    ...process.env,
    GITHUB_TOKEN: undefined,
    GH_TOKEN: undefined,
    CLOUDFLARE_API_TOKEN: undefined,
    OPSCREW_APP_ENV_FILE: undefined,
    OPSCREW_HOME: home,
    HCLOUD_TOKEN: HCLOUD,
    ...options.env,
  };
  // The records in `.opscrew/` are this computer's.
  claimLocalState(resolveProjectPaths(project.root, { env }), true);
  const deps = resolveMcpDeps({
    version: "0.0.0-test",
    env,
    fetch: forbiddenFetch,
    runner: options.sops === undefined ? projectRunner() : options.sops.runner(projectRunner()),
    clock: { now: () => new Date("2026-10-11T12:00:00.000Z") },
    cwd: project.root,
    scanners: () => defaultScanners({ includeExternal: false }),
  });
  deps.redactor.addLiteral(STRIPE, "STRIPE_SECRET_KEY");
  const server = new McpServer({ name: "opscrew", version: "0.0.0-test" });
  registerDeployTools(server, deps, { provisionServices: services, ...options.tools });

  const client = new Client(
    { name: "opscrew-test-client", version: "0.0.0" },
    options.elicit ? { capabilities: { elicitation: { form: {} } } } : {},
  );
  const elicited: ElicitRequestFormParams[] = [];
  const answer = options.elicit;
  if (answer) {
    client.setRequestHandler("elicitation/create", async (request) => {
      const params = request.params as ElicitRequestFormParams;
      elicited.push(params);
      return answer(params);
    });
  }
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([client.connect(clientTransport), server.connect(serverTransport)]);
  cleanups.push(async () => {
    await client.close();
    await server.close();
  });
  const outputs: CallToolResult[] = [];
  return {
    ...project,
    client,
    engine,
    github,
    elicited,
    outputs,
    deps,
    async call(name: string, args: Record<string, unknown> = {}) {
      const result = (await client.callTool({ name, arguments: args })) as CallToolResult;
      outputs.push(result);
      return result;
    },
  };
}

/** Approves every yes/no request and types the requested phrase. */
const approveAll: Answer = (params) => {
  const props = params.requestedSchema.properties;
  if ("confirmation" in props) {
    const phrase = /Type "([^"]+)"/.exec(String(props.confirmation?.title))?.[1] ?? "";
    const typed: ElicitResult = { action: "accept", content: { confirmation: phrase } };
    return typed;
  }
  const approved: ElicitResult = { action: "accept", content: { approve: true } };
  return approved;
};

function expectNoSecrets(h: Awaited<ReturnType<typeof connect>>) {
  const all = JSON.stringify([h.outputs, h.elicited]);
  expect(all).not.toContain(STRIPE);
  expect(all).not.toContain(HCLOUD);
  expect(all).not.toContain("PRIVATE KEY");
  for (const value of h.github.secrets.values()) {
    for (const line of value.split("\n")) {
      if (line.length >= 20 && !line.startsWith("-----")) expect(all).not.toContain(line);
    }
  }
}

const DEPLOY_TOOLS = [
  "opscrew_render",
  "opscrew_plan",
  "opscrew_apply",
  "opscrew_secure",
  "opscrew_verify",
];

// ---------------------------------------------------------------------------------------------

describe.skipIf(!findExecutable("git"))(
  "deploy tools",
  () => {
    it("lists the five deploy tools with schemas, annotations and the user-interaction flag", async () => {
      const h = await connect();
      const { tools } = await h.client.listTools();
      const byName = new Map(tools.map((tool) => [tool.name, tool]));
      for (const name of DEPLOY_TOOLS) {
        const tool = byName.get(name);
        expect(tool, name).toBeDefined();
        expect(tool?.title).toBeTruthy();
        expect(tool?.description?.length).toBeGreaterThan(80);
        expect(Object.keys(tool?.inputSchema.properties ?? {})).toContain("projectDir");
        expect(tool?.annotations, name).toBeDefined();
      }
      expect(byName.get("opscrew_render")?.annotations?.readOnlyHint).toBe(true);
      const apply = byName.get("opscrew_apply");
      expect(apply?.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: true });
      expect(Object.keys(apply?.inputSchema.properties ?? {})).toEqual(
        expect.arrayContaining(["planHash", "cloudflarePlanHash"]),
      );
      expect(apply?._meta).toMatchObject({ "anthropic/requiresUserInteraction": true });
      expect(byName.get("opscrew_plan")?._meta).toMatchObject({
        "anthropic/requiresUserInteraction": true,
      });
      expect(byName.get("opscrew_plan")?.annotations?.destructiveHint).toBe(false);
      // A provider whose credentials are a set has every variable named.
      expect(byName.get("opscrew_plan")?.description).toContain(
        "HCLOUD_TOKEN for Hetzner Cloud, DIGITALOCEAN_TOKEN for DigitalOcean, CNTB_OAUTH2_CLIENT_ID, CNTB_OAUTH2_CLIENT_SECRET, CNTB_OAUTH2_USER and CNTB_OAUTH2_PASS for Contabo, OVH_ENDPOINT, OVH_CLIENT_ID, OVH_CLIENT_SECRET and OVH_CLOUD_PROJECT_SERVICE for OVHcloud, KAMATERA_API_CLIENT_ID and KAMATERA_API_SECRET for Kamatera",
      );
    });

    it("opscrew_render previews the generated files without writing them", async () => {
      const h = await connect();
      const result = await h.call("opscrew_render");
      expect(result.isError, textOf(result)).toBeFalsy();
      const data = dataOf(result);
      expect(data.created).toEqual(
        expect.arrayContaining([
          "opscrew/infra/prod/main.tf",
          "opscrew/runtime/compose.yaml",
          ".github/workflows/opscrew-deploy.yml",
        ]),
      );
      expect(data.files.length).toBe(data.created.length);
      expect(textOf(result)).toContain("Nothing was written");
      expect(existsSync(path.join(h.root, "opscrew", "infra"))).toBe(false);
      expect(h.engine.calls).toEqual([]);
      expect(await h.git(h.root, "status", "--porcelain")).not.toContain("opscrew/infra");
    });

    it("opscrew_plan writes the files and returns hash, changes, cost and policies without applying", async () => {
      const h = await connect({ elicit: approveAll });
      const result = await h.call("opscrew_plan");
      expect(result.isError, textOf(result)).toBeFalsy();
      const data = dataOf(result);
      expect(data.planHash).toMatch(/^[0-9a-f]{64}$/);
      expect(data.changes).toHaveLength(3);
      expect(data.counts).toEqual({ create: 3, update: 0, delete: 0, replace: 0 });
      expect(data.cost.monthly).toEqual({ amount: 8.41, currency: "EUR" });
      expect(data.policy.length).toBeGreaterThan(0);
      expect(data.policy.every((p: { passed: boolean }) => p.passed)).toBe(true);
      expect(data.applyCommand).toBe(`opscrew provision --approve ${data.planHash}`);
      expect(textOf(result)).toContain(`Plan hash: ${data.planHash}`);
      expect(textOf(result)).toContain("Nothing was created");
      expect(h.engine.calls).toEqual(["init", "validate", "plan"]);
      expect(h.elicited).toEqual([]); // planning never asks the user for anything
      await expect(
        readFile(path.join(h.root, "opscrew/infra/prod/main.tf"), "utf8"),
      ).resolves.toContain("OpsCrew");

      // the preview now reports the written files as unchanged
      const render = await h.call("opscrew_render");
      expect(dataOf(render).created).toEqual([]);
      expect(dataOf(render).changed).toEqual([]);
    });

    it("opscrew_apply asks the user with the plan summary, applies, stores secrets and opens a pull request", async () => {
      const h = await connect({
        elicit: approveAll,
        env: { OPSCREW_APP_ENV_FILE: "production.env" },
      });
      const planHash = dataOf(await h.call("opscrew_plan")).planHash as string;
      const result = await h.call("opscrew_apply", { planHash });
      expect(result.isError, textOf(result)).toBeFalsy();

      const first = h.elicited[0];
      expect(first?.message).toContain(`Plan hash: ${planHash}`);
      expect(first?.message).toContain("3 to create");
      expect(first?.message).toContain("Estimated cost");
      expect(first?.requestedSchema.properties).toHaveProperty("approve");
      expect(dataOf(result).approvals.map((a: { kind: string }) => a.kind)).toEqual([
        "iac-apply",
        "github-secrets",
        "git-push",
        "pull-request",
      ]);
      for (const params of h.elicited) {
        for (const property of Object.values(params.requestedSchema.properties)) {
          expect(["boolean", "string"]).toContain(property.type);
        }
      }

      expect(h.engine.applied).toHaveLength(1);
      expect(h.engine.applied[0]?.approval.approvedPlanHash).toBe(planHash);
      expect(dataOf(result)).toMatchObject({
        applied: true,
        planHash,
        prUrl: PR_URL,
        secretsStored: true,
      });
      expect(textOf(result)).toContain(SERVER_IPV4);
      expect(textOf(result)).toContain(PR_URL);
      expect(h.github.secrets.get("OPSCREW_APP_ENV")).toContain(`STRIPE_SECRET_KEY=${STRIPE}`);
      expect(h.github.secrets.get("OPSCREW_HOST")).toBe(SERVER_IPV4);

      const plan = await readArtifact("plan", path.join(h.root, "opscrew", "plan.yaml"));
      expect(plan.deployment.lastPlanHash).toBe(planHash);
      expect(plan.approvals[0]?.approver).toContain("opscrew-test-client");
      expectNoSecrets(h);
    });

    it("opscrew_apply writes the recovery copy's first key only to keyOut and never returns it", async () => {
      const h = await connect({
        elicit: approveAll,
        env: { OPSCREW_SOPS_BIN: FAKE_SOPS },
        sops: new FakeSops(),
      });
      const keyOut = path.join(await tempDir("opscrew-mcp-keys-"), "age-key.txt");
      const planHash = dataOf(await h.call("opscrew_plan")).planHash as string;
      const result = await h.call("opscrew_apply", { planHash, keyOut });
      expect(result.isError, textOf(result)).toBeFalsy();
      const identity = (await readFile(keyOut, "utf8"))
        .split("\n")
        .find((line) => AGE_IDENTITY_LINE.test(line));
      expect(identity).toBeDefined();
      expect(ageKeyKind(identity ?? "")).toBe(
        agePostQuantumAvailable() ? "post-quantum" : "legacy",
      );
      expect(textOf(result)).toContain(`OpsCrew wrote your new age key to ${keyOut}.`);
      const audit = await auditText(h.root, h.deps.env);
      expect(audit).toContain('"action":"pull-request"');
      expect(JSON.stringify([h.outputs, h.elicited, audit])).not.toContain(identity);
      expectNoSecrets(h);
    });

    it("without OPSCREW_APP_ENV_FILE it applies but leaves the secrets to `opscrew provision`", async () => {
      const h = await connect({ elicit: approveAll });
      const planHash = dataOf(await h.call("opscrew_plan")).planHash as string;
      const result = await h.call("opscrew_apply", { planHash });
      expect(result.isError, textOf(result)).toBeFalsy();
      expect(dataOf(result).approvals.map((a: { kind: string }) => a.kind)).toEqual([
        "iac-apply",
        "git-push",
        "pull-request",
      ]);
      expect(h.github.secrets.size).toBe(0);
      expect(dataOf(result)).toMatchObject({ secretsStored: false, nextStep: "opscrew provision" });
      expect(textOf(result)).toContain("run `opscrew provision` in a terminal");
      expectNoSecrets(h);
    });

    it("opscrew_apply says plainly when the deployment files did not change or still need a push", async () => {
      const branch = "opscrew/deploy-setup";
      const outcomes = [
        { applied: false, outputs: {}, branch: "main", base: "main", published: false },
        {
          applied: false,
          outputs: {},
          branch: "main",
          base: "main",
          published: false,
          prUrl: PR_URL,
        },
        { applied: false, outputs: {}, branch, base: "main", published: false },
        { applied: false, outputs: {}, branch, base: "main", published: true, pushed: false },
      ];
      const h = await connect({
        elicit: approveAll,
        env: { OPSCREW_APP_ENV_FILE: "production.env" },
        // opscrew_plan plans for real; each opscrew_apply gets the next outcome.
        tools: {
          runProvision: async (phase, options) =>
            options?.planOnly === true
              ? runProvision(phase, options)
              : (outcomes.shift() ?? { applied: false, outputs: {} }),
        },
      });
      const planHash = dataOf(await h.call("opscrew_plan")).planHash as string;

      const nothing = textOf(await h.call("opscrew_apply", { planHash }));
      expect(nothing).toContain(
        "The deployment files did not change, so nothing was committed and no pull request was opened.",
      );
      expect(nothing).toContain("Next: call opscrew_verify to check the live site.");
      expect(nothing).not.toContain("committed on branch");
      expect(nothing).not.toContain("merge the pull request");

      // A pull request from earlier that is still open is still shown, with its merge.
      const open = textOf(await h.call("opscrew_apply", { planHash }));
      expect(open).toContain(
        `The deployment files did not change, so nothing was committed. The pull request from earlier is still open: ${PR_URL}`,
      );
      expect(open).toContain("Next: merge the pull request to deploy, then call opscrew_verify.");

      // Still on the deploy branch, whose files are on main: how to switch back.
      const merged = textOf(await h.call("opscrew_apply", { planHash }));
      expect(merged).toContain(
        `They are already on main on GitHub, but this clone is still on ${branch}: switch to main and pull (\`git switch main && git pull\`).`,
      );
      expect(merged).toContain("Next: call opscrew_verify to check the live site.");

      // An earlier commit whose push was refused again: the branch still needs pushing.
      const unpushed = textOf(await h.call("opscrew_apply", { planHash }));
      expect(unpushed).toContain(
        `The deployment files are committed on branch ${branch}, which still needs pushing: push it (\`git push -u origin ${branch}\`) and open a pull request into main.`,
      );
      expect(unpushed).toContain(
        "Next: once the branch is pushed, merge its pull request to deploy, then call opscrew_verify.",
      );
      expect(unpushed).not.toContain("nothing was committed");
    });

    it("opscrew_apply names the user's own release where no pipeline deploys the app (123)", async () => {
      const outcomes = [
        { applied: false, outputs: {}, branch: "main", base: "main", prUrl: PR_URL },
        { applied: false, outputs: {}, branch: "main", base: "main", published: false },
      ];
      const h = await connect({
        elicit: approveAll,
        tools: {
          runProvision: async (phase, options) =>
            options?.planOnly === true
              ? runProvision(phase, options)
              : (outcomes.shift() ?? { applied: false, outputs: {} }),
        },
      });
      const planHash = dataOf(await h.call("opscrew_plan")).planHash as string;
      await writeArtifact("plan", path.join(h.root, "opscrew", "plan.yaml"), releasedPlan());

      const open = textOf(await h.call("opscrew_apply", { planHash }));
      expect(open).toContain("writes them on the app's server");
      expect(open).not.toContain("stores the GitHub Actions secrets");
      expect(open).toContain(
        "Then: merge the pull request (that deploys nothing) and pull it, then ask the user to run `npx opscrew release` in a terminal, which no tool does, then call opscrew_verify.",
      );
      const merged = textOf(await h.call("opscrew_apply", { planHash }));
      expect(merged).toContain("Then: ask the user to run `npx opscrew release` in a terminal");
      expect(merged).not.toContain("merge");
    });

    it("refuses when the user declines and names the terminal command, never its --approve", async () => {
      const h = await connect({ elicit: () => ({ action: "decline" }) });
      const planHash = dataOf(await h.call("opscrew_plan")).planHash as string;
      const result = await h.call("opscrew_apply", { planHash });
      expect(result.isError).toBe(true);
      expect(dataOf(result).error.code).toBe("APPROVAL_REFUSED");
      expect(textOf(result)).toContain(
        "ask them to run `opscrew provision` in a terminal in the project directory: it shows each plan and asks.",
      );
      expect(JSON.stringify(result)).not.toContain("--approve");
      expect(h.elicited).toHaveLength(1);
      expect(h.engine.calls).not.toContain("apply");

      // accepting the form but leaving "approve" unticked is a refusal too
      const unticked = await connect({
        elicit: () => ({ action: "accept", content: { approve: false } }),
      });
      const hash = dataOf(await unticked.call("opscrew_plan")).planHash as string;
      expect((await unticked.call("opscrew_apply", { planHash: hash })).isError).toBe(true);
      expect(unticked.engine.applied).toEqual([]);
    });

    it("a destroying plan needs the typed resource name; a wrong phrase refuses", async () => {
      const destroy = [change("this", "hcloud_server", "replace")];
      const wrong = await connect({
        engine: new FakeEngine({ changes: destroy }),
        elicit: () => ({ action: "accept", content: { confirmation: "yes" } }),
      });
      const planned = await wrong.call("opscrew_plan");
      expect(dataOf(planned).hasDestroy).toBe(true);
      expect(textOf(planned)).toContain('type "shop"');
      const planHash = dataOf(planned).planHash as string;
      const refused = await wrong.call("opscrew_apply", { planHash });
      expect(refused.isError).toBe(true);
      expect(textOf(refused)).toContain("confirmation phrase did not match");
      expect(wrong.elicited[0]?.requestedSchema.properties).toHaveProperty("confirmation");
      expect(wrong.elicited[0]?.message).toContain("deletes or replaces");
      expect(wrong.engine.applied).toEqual([]);

      const right = await connect({
        engine: new FakeEngine({ changes: destroy }),
        elicit: approveAll,
      });
      const hash = dataOf(await right.call("opscrew_plan")).planHash as string;
      const applied = await right.call("opscrew_apply", { planHash: hash });
      expect(applied.isError, textOf(applied)).toBeFalsy();
      expect(right.engine.applied[0]?.approval).toMatchObject({
        approvedPlanHash: hash,
        allowDestroy: true,
      });
    });

    it("asks for the app's name too when an empty server takes a lost one's place", async () => {
      const deployed = testPlan({ deployed: true, userSecret: false });
      const plan = DeployPlanSchema.parse({
        ...deployed,
        environment: { deploySource: { from: "promote", source: "staging" } },
      });
      const changes = [
        change("this", "hcloud_server", "create"),
        {
          ...change("this", "hcloud_firewall", "delete"),
          address: "module.server_worker1.hcloud_firewall.this",
        },
      ];
      const answered = async (confirmation: string) => {
        const h = await connect({
          plan,
          engine: new FakeEngine({ changes }),
          elicit: (params) =>
            "confirmation" in params.requestedSchema.properties
              ? { action: "accept", content: { confirmation } }
              : approveAll(params),
        });
        await writeStagingPlan(h.root, plan);
        return h;
      };
      const partial = await answered("shop-worker1");
      const planned = await partial.call("opscrew_plan", { environment: "prod" });
      expect(textOf(planned)).toContain('type "shop shop-worker1"');
      expect(textOf(planned)).toContain("a new, empty server in place of the one that is gone");
      const planHash = dataOf(planned).planHash as string;
      const refused = await partial.call("opscrew_apply", { planHash, environment: "prod" });
      expect(textOf(refused)).toContain("confirmation phrase did not match");
      expect(partial.engine.applied).toEqual([]);

      const both = await answered("shop shop-worker1");
      const hash = dataOf(await both.call("opscrew_plan", { environment: "prod" }))
        .planHash as string;
      const applied = await both.call("opscrew_apply", { planHash: hash, environment: "prod" });
      expect(both.engine.applied, textOf(applied)).toHaveLength(1);
    });

    it("refuses without elicitation support and never applies on the model's say-so", async () => {
      const h = await connect();
      const planHash = dataOf(await h.call("opscrew_plan")).planHash as string;
      const result = await h.call("opscrew_apply", { planHash });
      expect(result.isError).toBe(true);
      expect(dataOf(result).error.code).toBe("APPROVAL_REFUSED");
      expect(textOf(result)).toContain(
        "cannot show OpsCrew's approval dialog (MCP elicitation), so OpsCrew changes nothing. Nothing was changed.",
      );
      expect(textOf(result)).toContain(
        `Ask the user to run \`opscrew provision --approve ${planHash}\` in a terminal in the project directory; it shows each plan before it asks.`,
      );
      expect(h.engine.calls).not.toContain("apply");
    });

    it("opscrew_plan's terminal command repeats the engine the call asked for", async () => {
      const h = await connect({ elicit: approveAll });
      const chosen = dataOf(await h.call("opscrew_plan", { engine: "terraform" }));
      expect(chosen.applyCommand).toBe(
        `opscrew provision --approve ${chosen.planHash} --engine terraform`,
      );
      const auto = dataOf(await h.call("opscrew_plan", { engine: "auto" }));
      expect(auto.applyCommand).toBe(`opscrew provision --approve ${auto.planHash}`);
    });

    it("rejects malformed and unknown plan hashes before asking anything", async () => {
      const h = await connect({ elicit: approveAll });
      const bad = await h.call("opscrew_apply", { planHash: "abc" });
      expect(dataOf(bad).error.code).toBe("INVALID_INPUT");
      const unknown = await h.call("opscrew_apply", { planHash: "0".repeat(64) });
      expect(dataOf(unknown).error.code).toBe("PLAN_HASH_MISMATCH");
      expect(textOf(unknown)).toContain("opscrew_plan");
      expect(h.elicited).toEqual([]);
      expect(h.engine.calls).toEqual([]);
    });

    it("opscrew_secure returns the checks, problems and report path", async () => {
      const remote: RemoteExec = {
        host: SERVER_IPV4,
        run: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
      };
      const s = await connect({
        plan: testPlan({ deployed: true }),
        tools: { secure: { remote, tcpConnect: async () => false, probeTimeoutMs: 10 } },
      });
      const result = await s.call("opscrew_secure", { offline: true });
      expect(result.isError, textOf(result)).toBeFalsy();
      const data = dataOf(result);
      expect(data.reportPath).toBe("opscrew/SECURITY_REPORT.md");
      expect(data.hostChecks.length).toBeGreaterThan(0);
      expect(data.probes.length).toBeGreaterThan(0);
      expect(typeof data.passed).toBe("boolean");
      expect(data.scan.counts).toBeDefined();
      expect(textOf(result)).toContain("Report: opscrew/SECURITY_REPORT.md");
      await expect(
        readFile(path.join(s.root, "opscrew", "SECURITY_REPORT.md"), "utf8"),
      ).resolves.toContain("shop");
      expect(s.engine.calls).toEqual([]);
      expect(data.deep).toBeUndefined();
    });

    it("opscrew_secure with deep returns the deeper checks per tool", async () => {
      const remote: RemoteExec = {
        host: SERVER_IPV4,
        run: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
      };
      // No Docker on this computer: ssh-audit and testssl.sh are skipped with how to enable them.
      const docker = { run: async () => ({ exitCode: 127, stdout: "", stderr: "not found" }) };
      const s = await connect({
        plan: testPlan({ deployed: true }),
        tools: { secure: { remote, docker, tcpConnect: async () => false, probeTimeoutMs: 10 } },
      });
      const result = await s.call("opscrew_secure", { offline: true, deep: true });
      expect(result.isError, textOf(result)).toBeFalsy();
      const tools = (dataOf(result).deep as { tool: string }[]).map((run) => run.tool);
      expect(tools).toContain("ssh-audit");
      expect(textOf(result)).toContain("Deeper check: ssh-audit");
      await expect(
        readFile(path.join(s.root, "opscrew", "SECURITY_REPORT.md"), "utf8"),
      ).resolves.toContain("## Deeper checks");
    });

    it("opscrew_verify returns the check results, or says to provision first", async () => {
      const fresh = await connect();
      const missing = await fresh.call("opscrew_verify");
      expect(missing.isError).toBe(true);
      expect(dataOf(missing).error.code).toBe("PHASE_PRECONDITION");
      expect(textOf(missing)).toContain("opscrew provision");

      const site: FetchLike = async (input) => {
        const url = String(input);
        if (url.endsWith("/api/health")) return new Response("ok");
        if (url.endsWith("/.env") || url.endsWith("/.git/config")) {
          return new Response("not found", { status: 404 });
        }
        return new Response("<!doctype html><p>shop</p>");
      };
      const h = await connect({
        plan: testPlan({ deployed: true }),
        tools: {
          verify: {
            fetch: site,
            resolver: { resolve4: async () => [SERVER_IPV4], resolve6: async () => [] },
            tcpConnect: async () => true,
            timeoutMs: 100,
          },
        },
      });
      const result = await h.call("opscrew_verify");
      expect(result.isError, textOf(result)).toBeFalsy();
      const data = dataOf(result);
      expect(data.checks.length).toBeGreaterThan(0);
      expect(data.summary).toMatch(/\d+ passed, \d+ failed/);
      expect(data.runbookPath).toBe("opscrew/RUNBOOK.md");
      expect(textOf(result)).toContain("Runbook: opscrew/RUNBOOK.md");
      expect(data.checks.some((c: { id: string; status: string }) => c.status === "pass")).toBe(
        true,
      );
      await expect(readFile(path.join(h.root, "opscrew", "RUNBOOK.md"), "utf8")).resolves.toContain(
        SERVER_IPV4,
      );
      // The site sends no security headers: their fix names prod's flag once staging exists.
      expect(textOf(result)).toContain("re-run `opscrew provision` to regenerate it");
      const prod = testPlan({ deployed: true });
      await writeArtifact(
        "plan",
        path.join(h.root, "opscrew", "environments", "staging", "plan.yaml"),
        DeployPlanSchema.parse({
          ...prod,
          environment: { name: "staging" },
          app: { ...prod.app, name: "shop-staging" },
          infra: { ...prod.infra, dir: "opscrew/infra/staging" },
          cicd: { ...prod.cicd, workflowPath: ".github/workflows/opscrew-deploy-staging.yml" },
        }),
      );
      const named = await h.call("opscrew_verify", { environment: "prod" });
      expect(textOf(named)).toContain("re-run `opscrew provision --env prod` to regenerate it");
    });

    it("opscrew_verify formats a no-web app by app name and omits url", async () => {
      const base = testPlan({ deployed: true });
      const { port: _port, healthPath: _healthPath, ...appRest } = base.app;
      const plan = DeployPlanSchema.parse({
        ...base,
        app: { ...appRest, name: "bot", healthCheck: { kind: "process" } },
        deploy: { ...base.deploy, strategy: "recreate" },
        dns: { provider: "none", proxied: false, www: false },
        security: { ...base.security, httpAllowedFrom: "any" },
      });
      const passing = await connect({
        plan,
        tools: {
          verify: {
            remote: (host) => ({
              host,
              run: async () => ({ exitCode: 0, stdout: "running false 0 \n", stderr: "" }),
            }),
          },
        },
      });
      const ok = await passing.call("opscrew_verify");
      expect(ok.isError, textOf(ok)).toBeFalsy();
      expect(textOf(ok)).toContain("bot is running (");
      expect(textOf(ok)).not.toContain(" is live and healthy");
      expect(dataOf(ok).passed).toBe(true);
      expect(dataOf(ok).url).toBeUndefined();

      const failing = await connect({
        plan,
        tools: {
          verify: {
            remote: (host) => ({
              host,
              run: async () => ({
                exitCode: 0,
                stdout: "exited false 1  start-error\n",
                stderr: "",
              }),
            }),
          },
        },
      });
      const bad = await failing.call("opscrew_verify");
      expect(textOf(bad)).toContain("Verification of bot found problems (");
      expect(dataOf(bad).passed).toBe(false);
      expect(dataOf(bad).url).toBeUndefined();

      const stopped = await connect({
        plan,
        tools: {
          verify: {
            remote: (host) => ({
              host,
              run: async () => ({ exitCode: 0, stdout: "exited false 0 \n", stderr: "" }),
            }),
          },
        },
      });
      const warned = textOf(await stopped.call("opscrew_verify"));
      expect(warned).toContain("No check of bot failed, but read the warning about its process (");
      expect(warned).not.toContain("bot is running");
    });
  },
  120_000,
);

/** The app on the user's computer: prod's plan with the localhost target. */
function localhostPlan() {
  const base = testPlan({ userSecret: false });
  return DeployPlanSchema.parse({
    ...base,
    target: {
      provider: "localhost",
      mode: "local-compose",
      arch: "amd64",
      ports: { https: 8443, http: 8080 },
      image: "registry",
      edge: "caddy",
    },
    dns: { provider: "none", proxied: false },
    cost: { ...base.cost, monthly: { amount: 0, currency: "EUR" }, breakdown: [] },
  });
}

/** The local plan the fake provision saves and asks for, as `provisionLocalhost` does. */
const LOCAL: LocalPlan = {
  schemaVersion: 1,
  purpose: "setup",
  app: "shop",
  environment: "prod",
  project: "opscrew-shop",
  address: "https://shop.localhost:8443",
  ports: { https: 8443, http: 8080 },
  items: [{ kind: "container", name: "opscrew-shop-web-1", action: "create" }],
};
const LOCAL_HASH = localPlanHash(LOCAL);

/**
 * Provision on the user's computer as the tools see it: `--plan-only` saves and shows the local
 * plan; an apply asks for it as `host-apply` by its hash and refuses as `provisionLocalhost` does.
 */
const localProvision: typeof runProvision = async (phase, options) => {
  const details = describeLocalPlan(LOCAL, LOCAL_HASH);
  if (options?.planOnly === true) {
    await mkdir(path.dirname(localPlanFile(phase.paths, LOCAL_HASH)), { recursive: true });
    await writeFile(localPlanFile(phase.paths, LOCAL_HASH), JSON.stringify(LOCAL));
    phase.reporter.info(details);
    return { applied: false, localPlanHash: LOCAL_HASH, localApplied: false, outputs: {} };
  }
  const approval = await phase.approvals.request({
    kind: "host-apply",
    title: "Run shop on this computer (https://shop.localhost:8443)",
    details,
    planHash: LOCAL_HASH,
  });
  if (!approval.approved) {
    throw new PlanRefusedError({
      plan: "local plan",
      ...(approval.reason ? { reason: approval.reason } : {}),
      unchanged: "Nothing on this computer was changed.",
      hint: `To apply it later without prompts, run: opscrew provision --approve ${LOCAL_HASH}`,
    });
  }
  return {
    applied: false,
    localPlanHash: LOCAL_HASH,
    localApplied: true,
    outputs: { url: LOCAL.address },
  };
};

describe.skipIf(!findExecutable("git"))("an environment on the user's computer", () => {
  it("opscrew_plan returns the local plan's hash, and opscrew_apply applies it after the dialog", async () => {
    const h = await connect({
      elicit: approveAll,
      plan: localhostPlan(),
      tools: { runProvision: localProvision },
    });
    const planned = await h.call("opscrew_plan");
    expect(planned.isError, textOf(planned)).toBeFalsy();
    expect(dataOf(planned).localPlanHash).toBe(LOCAL_HASH);
    expect(textOf(planned)).toContain(`Local plan hash: ${LOCAL_HASH}`);
    expect(textOf(planned)).toContain("nothing on the user's computer was changed");
    expect(textOf(planned)).toContain(`call opscrew_apply with planHash ${LOCAL_HASH}`);
    expect(dataOf(planned).applyCommand).toBe(`opscrew provision --approve ${LOCAL_HASH}`);

    const applied = await h.call("opscrew_apply", { planHash: LOCAL_HASH });
    expect(applied.isError, textOf(applied)).toBeFalsy();
    expect(h.elicited.some((e) => e.message.includes(`Local plan hash: ${LOCAL_HASH}`))).toBe(true);
    expect(textOf(applied)).toContain(
      `Ran the app on the user's computer (local plan ${LOCAL_HASH}).`,
    );
    expect(textOf(applied)).toContain(
      "Next: call opscrew_verify to check the app on the user's computer.",
    );
    expect(textOf(applied)).not.toContain("deploy secrets are NOT stored");
    expect(dataOf(applied)).toMatchObject({ localPlanHash: LOCAL_HASH, localApplied: true });
  });

  it("a declined local plan changes nothing, and the reply never offers --approve", async () => {
    const h = await connect({
      elicit: () => ({ action: "decline" }),
      plan: localhostPlan(),
      tools: { runProvision: localProvision },
    });
    await h.call("opscrew_plan");
    const refused = await h.call("opscrew_apply", { planHash: LOCAL_HASH });
    expect(refused.isError).toBe(true);
    expect(textOf(refused)).toContain("The local plan was not approved");
    expect(textOf(refused)).toContain("Nothing on this computer was changed.");
    expect(textOf(refused)).toContain("`opscrew provision`");
    expect(JSON.stringify(refused)).not.toContain("--approve");
  });

  it("refuses a hash no saved local plan has", async () => {
    const h = await connect({
      elicit: approveAll,
      plan: localhostPlan(),
      tools: { runProvision: localProvision },
    });
    const refused = await h.call("opscrew_apply", { planHash: "ab".repeat(32) });
    expect(refused.isError).toBe(true);
    expect(textOf(refused)).toContain(`No saved plan has the hash ${"ab".repeat(32)}.`);
    expect(h.elicited).toEqual([]);
  });
});

/** The host plan of a runner machine the fake provision saves (only its steps are read back). */
const RUNNER_HASH = "cd".repeat(32);

describe.skipIf(!findExecutable("git"))("a runner machine's host plan", () => {
  /** Provision whose only change is the environment's runner on a runner machine. */
  function machineProvision(seen: { approveHashes?: readonly string[] }): typeof runProvision {
    return async (phase, options) => {
      if (options?.planOnly === true) {
        const file = hostPlanFile(phase.paths, RUNNER_HASH);
        await mkdir(path.dirname(file), { recursive: true });
        await writeFile(
          file,
          JSON.stringify({ steps: [{ id: "github-runner", state: "change" }] }),
        );
        phase.reporter.info(
          `Host plan for the runner machine home: 1 to change.\n  ~ github-runner\nHost plan hash: ${RUNNER_HASH}`,
        );
        return { applied: false, runnerHostPlanHashes: [RUNNER_HASH], outputs: {} };
      }
      seen.approveHashes = options?.approveHashes;
      const approval = await phase.approvals.request({
        kind: "host-apply",
        title:
          "Install the GitHub Actions runner of shop on the runner machine home, run as deploy",
        details: `Host plan hash: ${RUNNER_HASH}`,
        planHash: RUNNER_HASH,
      });
      if (!approval.approved) throw new Error("not approved");
      return { applied: false, runnerHostPlanHashes: [RUNNER_HASH], outputs: {}, published: false };
    };
  }

  it("is returned by opscrew_plan with its hash and applied by opscrew_apply after its dialog", async () => {
    const seen: { approveHashes?: readonly string[] } = {};
    const h = await connect({
      elicit: approveAll,
      tools: { runProvision: machineProvision(seen) },
    });
    const planned = await h.call("opscrew_plan");
    expect(planned.isError, textOf(planned)).toBeFalsy();
    expect(dataOf(planned).runnerHostPlanHashes).toEqual([RUNNER_HASH]);
    expect(textOf(planned)).toContain("Host plan for the runner machine home: 1 to change.");
    expect(textOf(planned)).toContain(`runnerHostPlanHashes ["${RUNNER_HASH}"]`);
    expect(dataOf(planned).applyCommand).toBe(`opscrew provision --approve ${RUNNER_HASH}`);

    const unknown = await h.call("opscrew_apply", { runnerHostPlanHashes: ["ef".repeat(32)] });
    expect(unknown.isError).toBe(true);
    expect(textOf(unknown)).toContain("No saved host plan of a runner machine has the hash");

    const applied = await h.call("opscrew_apply", { runnerHostPlanHashes: [RUNNER_HASH] });
    expect(applied.isError, textOf(applied)).toBeFalsy();
    expect(seen.approveHashes).toEqual([RUNNER_HASH]);
    expect(h.elicited.map((e) => e.message).join("\n")).toContain(
      "Install the GitHub Actions runner of shop on the runner machine home",
    );
    expect(textOf(applied)).toContain(`The runner machines' host plans: ${RUNNER_HASH}.`);
  });

  it("opscrew_plan and opscrew_apply pass skipOtherAppsCheck to provision, and the terminal command repeats it", async () => {
    const skips: (boolean | undefined)[] = [];
    const provision = machineProvision({});
    const h = await connect({
      elicit: approveAll,
      tools: {
        runProvision: async (phase, options) => {
          skips.push(options?.skipOtherAppsCheck);
          return provision(phase, options);
        },
      },
    });
    const planned = await h.call("opscrew_plan", { skipOtherAppsCheck: true });
    expect(planned.isError, textOf(planned)).toBeFalsy();
    expect(dataOf(planned).applyCommand).toBe(
      `opscrew provision --approve ${RUNNER_HASH} --skip-other-apps-check`,
    );
    const applied = await h.call("opscrew_apply", {
      runnerHostPlanHashes: [RUNNER_HASH],
      skipOtherAppsCheck: true,
    });
    expect(applied.isError, textOf(applied)).toBeFalsy();
    expect(await h.call("opscrew_plan")).toBeDefined();
    expect(skips).toEqual([true, true, undefined]);
  });
});

/** The host plan of the server's runner on a server OpsCrew created (only its steps are read back). */
const SERVER_RUNNER_HASH = "ab".repeat(32);

describe.skipIf(!findExecutable("git"))("the server runner's host plan on a cloud server", () => {
  /** Provision whose only change is the runner on the server OpsCrew created. */
  const serverRunnerProvision: typeof runProvision = async (phase, options) => {
    if (options?.planOnly === true) {
      const file = hostPlanFile(phase.paths, SERVER_RUNNER_HASH);
      await mkdir(path.dirname(file), { recursive: true });
      await writeFile(file, JSON.stringify({ steps: [{ id: "github-runner", state: "change" }] }));
      phase.reporter.info(
        `Host plan for your server: 1 to change.\n  ~ github-runner\nHost plan hash: ${SERVER_RUNNER_HASH}`,
      );
      return { applied: false, hostPlanHash: SERVER_RUNNER_HASH, outputs: {} };
    }
    const approval = await phase.approvals.request({
      kind: "host-apply",
      title: "Install the GitHub Actions runner of shop on the server, run as deploy",
      details: `Host plan hash: ${SERVER_RUNNER_HASH}`,
      planHash: SERVER_RUNNER_HASH,
    });
    if (!approval.approved) throw new Error("not approved");
    return {
      applied: false,
      hostPlanHash: SERVER_RUNNER_HASH,
      hostApplied: true,
      outputs: {},
      published: false,
    };
  };

  it("is applied by opscrew_apply with the hash opscrew_plan returned", async () => {
    const h = await connect({ elicit: approveAll, tools: { runProvision: serverRunnerProvision } });
    const planned = await h.call("opscrew_plan");
    expect(planned.isError, textOf(planned)).toBeFalsy();
    expect(dataOf(planned).hostPlanHash).toBe(SERVER_RUNNER_HASH);
    expect(textOf(planned)).toContain(`call opscrew_apply with planHash ${SERVER_RUNNER_HASH}`);

    const applied = await h.call("opscrew_apply", { planHash: SERVER_RUNNER_HASH });
    expect(applied.isError, textOf(applied)).toBeFalsy();
    expect(textOf(applied)).toContain(
      `Applied the server's host plan ${SERVER_RUNNER_HASH} (its runner).`,
    );
    expect(dataOf(applied)).toMatchObject({ hostPlanHash: SERVER_RUNNER_HASH, hostApplied: true });

    // Beside another plan it is passed as hostPlanHash, on a cloud server as on the user's own.
    const beside = await h.call("opscrew_apply", {
      cloudflarePlanHash: "cd".repeat(32),
      hostPlanHash: SERVER_RUNNER_HASH,
    });
    expect(beside.isError, textOf(beside)).toBeFalsy();
    const unknown = await h.call("opscrew_apply", {
      cloudflarePlanHash: "cd".repeat(32),
      hostPlanHash: "ef".repeat(32),
    });
    expect(textOf(unknown)).toContain(`No saved host plan has the hash ${"ef".repeat(32)}.`);
  });
});

/** A static site of `shop` on GitHub Pages at docs.example.com. */
function pagesPlan() {
  const base = testPlan({ userSecret: false });
  return DeployPlanSchema.parse({
    ...base,
    target: {
      provider: "github-pages",
      mode: "pages-workflow",
      site: { tool: "none", outputDir: "site" },
    },
    services: [],
    dns: { provider: "cloudflare", domain: "docs.example.com", proxied: false },
    security: { wafCustomRules: false },
    cost: { ...base.cost, monthly: { amount: 0, currency: "USD" }, breakdown: [] },
  });
}

const PAGES_HASH = "9a".repeat(32);

/**
 * Provision on GitHub Pages as the tools see it: `--plan-only` shows the Pages plan; an apply asks
 * for it as `pages-apply` by its hash. Records the options each run got.
 */
function pagesProvision(seen: Parameters<typeof runProvision>[1][]): typeof runProvision {
  return async (phase, options) => {
    seen.push(options);
    const details = `Pages plan for the GitHub Pages site of acme/shop\n  + Turn GitHub Pages on\nPages plan hash: ${PAGES_HASH}`;
    if (options?.planOnly === true) {
      phase.reporter.info(details);
      return { applied: false, pagesPlanHash: PAGES_HASH, outputs: {} };
    }
    const approval = await phase.approvals.request({
      kind: "pages-apply",
      title: "Apply the Pages plan to the GitHub Pages site of acme/shop (1 change)",
      details,
      planHash: PAGES_HASH,
    });
    if (!approval.approved) {
      throw new PlanRefusedError({
        plan: "Pages plan",
        ...(approval.reason ? { reason: approval.reason } : {}),
        unchanged: "Nothing was changed.",
        hint: `To apply it later without prompts, run: opscrew provision --approve ${PAGES_HASH}`,
      });
    }
    return { applied: false, pagesPlanHash: PAGES_HASH, outputs: {} };
  };
}

describe.skipIf(!findExecutable("git"))("a site on GitHub Pages", () => {
  it("opscrew_plan returns the Pages plan's hash, and opscrew_apply applies it after the dialog", async () => {
    const seen: Parameters<typeof runProvision>[1][] = [];
    const h = await connect({
      elicit: approveAll,
      plan: pagesPlan(),
      tools: { runProvision: pagesProvision(seen) },
    });
    const planned = await h.call("opscrew_plan", { pagesVerification: "abc123" });
    expect(planned.isError, textOf(planned)).toBeFalsy();
    expect(dataOf(planned).pagesPlanHash).toBe(PAGES_HASH);
    expect(textOf(planned)).toContain("Pages plan for the GitHub Pages site of acme/shop");
    expect(textOf(planned)).toContain(`call opscrew_apply with pagesPlanHash ${PAGES_HASH}`);
    expect(dataOf(planned).applyCommand).toBe(`opscrew provision --approve ${PAGES_HASH}`);
    expect(seen[0]).toMatchObject({ planOnly: true, pagesVerification: "abc123" });

    const applied = await h.call("opscrew_apply", {
      pagesPlanHash: PAGES_HASH,
      pagesVerification: "abc123",
    });
    expect(applied.isError, textOf(applied)).toBeFalsy();
    expect(h.elicited.some((e) => e.message.includes(`Pages plan hash: ${PAGES_HASH}`))).toBe(true);
    expect(textOf(applied)).toContain(
      `Applied the Pages plan ${PAGES_HASH} to the GitHub Pages site.`,
    );
    expect(seen[1]).toMatchObject({ pagesVerification: "abc123" });
    expect(seen[1]?.approveHashes).toContain(PAGES_HASH);
  });

  it("after an applied Pages plan, a declined DNS plan never says nothing was applied", async () => {
    const dns = "8c".repeat(32);
    const provision: typeof runProvision = async (phase, options) => {
      await pagesProvision([])(phase, options);
      const approval = await phase.approvals.request({
        kind: "iac-apply",
        title: "Apply the infrastructure plan on Cloudflare: the DNS records of docs.example.com",
        details: `Plan hash: ${dns}`,
        planHash: dns,
      });
      if (!approval.approved) {
        throw new PlanRefusedError({
          plan: "plan",
          unchanged: "No DNS record was created.",
          hint: `To apply it later without prompts, run: opscrew provision --approve ${dns}`,
        });
      }
      return { applied: true, outputs: {} };
    };
    const h = await connect({
      // The Pages plan is approved, the DNS records' plan declined.
      elicit: (params) =>
        params.message.includes("Pages plan hash") ? approveAll(params) : { action: "decline" },
      plan: pagesPlan(),
      tools: { runProvision: provision },
    });
    const refused = await h.call("opscrew_apply", { pagesPlanHash: PAGES_HASH });
    expect(refused.isError).toBe(true);
    expect(textOf(refused)).not.toContain("Nothing was applied");
    expect(textOf(refused)).toContain("it continues where this stopped");
  });

  it("refuses a Pages plan opscrew_plan did not return, before any dialog", async () => {
    const h = await connect({
      elicit: approveAll,
      plan: pagesPlan(),
      tools: { runProvision: pagesProvision([]) },
    });
    const refused = await h.call("opscrew_apply", { pagesPlanHash: "7b".repeat(32) });
    expect(refused.isError).toBe(true);
    expect(h.elicited).toEqual([]);
    expect(textOf(refused)).toContain("opscrew_plan did not return this Pages plan to the user");
    expect(JSON.stringify(refused)).not.toContain("--approve");
  });
});

describe("the approval dialog's text", () => {
  const request = {
    kind: "iac-apply",
    title: "Create 3 resources on Hetzner Cloud",
    details: "+ hcloud_server.app",
    planHash: "ab".repeat(32),
  } as const;

  it("labels the cost as the change in the monthly cost, with its sign", () => {
    const more = approvalMessage({ ...request, costDelta: { amount: 4.51, currency: "EUR" } });
    expect(more).toContain("Monthly cost change: +€4.51");
    expect(more).not.toContain("Monthly cost:");
    const less = approvalMessage({ ...request, costDelta: { amount: -4.51, currency: "EUR" } });
    expect(less).toContain("Monthly cost change: -€4.51");
  });
});
describe.skipIf(!findExecutable("git"))("a promotion during a Cloudflare move", () => {
  it.each(["opscrew_plan", "opscrew_apply"])("%s sends the user to the terminal", async (tool) => {
    const h = await connect({
      tools: {
        runProvision: async (phase) => {
          phase.reporter.info("The deploys of shop/prod stay paused.");
          return {
            applied: false,
            outputs: {},
            promotion: { secretsHash: "b8".repeat(32), resumed: false },
          };
        },
      },
      elicit: () => ({ action: "accept", content: {} }),
    });
    const plans = tool === "opscrew_apply" ? { cloudflarePlanHash: "cd".repeat(32) } : {};
    const reply = await h.call(tool, plans);
    expect(textOf(reply)).toContain("The deploys of shop/prod stay paused.");
    expect(textOf(reply)).toContain("run `npx opscrew provision` in their terminal");
    expect(textOf(reply)).not.toContain("merge the pull request to deploy");
    expect(dataOf(reply).promotion).toMatchObject({ resumed: false });
  });
});
const pgHash = "a7".repeat(32);
describe.skipIf(!findExecutable("git"))("PostgreSQL maintenance through the deploy plugin", () => {
  function maintenance(
    approvalHash = pgHash,
    step: "cutover" | "rehearsal" = "cutover",
  ): typeof runProvision {
    return async (phase, options) => {
      options?.onPostgresRebuild?.();
      phase.reporter.warn("private database diagnostic");
      const result = {
        applied: false,
        outputs: {},
        postgresRebuildPlanHash: pgHash,
        postgresRebuildSummary: {
          phase: step,
          text: "Review the database maintenance.",
          minutes: 18,
        },
        postgresCutover: step === "cutover",
      };
      if (options?.planOnly) return result;
      const decision = await phase.approvals.request({
        ...(step === "cutover"
          ? {
              kind: "iac-apply" as const,
              title: "Activate the database",
              allowDestroy: true,
              confirmPhrase: "shop",
            }
          : {
              kind: "remote-exec" as const,
              title: "Rehearse the PostgreSQL extension upgrade for db",
            }),
        details: "Human-only database details",
        planHash: approvalHash,
      });
      if (!decision.approved) throw Error("The database approval was refused.");
      return {
        ...result,
        applied: true,
        ...(step === "rehearsal"
          ? { postgresRebuildArchive: "private archive checksum" }
          : { postgresActivated: true }),
      };
    };
  }
  it("shows the maintenance plan, then asks the human for the app name", async () => {
    const h = await connect({
      tools: { runProvision: maintenance() },
      elicit: () => ({
        action: "accept",
        content: { confirmation: "shop" },
      }),
    });
    const plan = await h.call("opscrew_plan");
    expect(dataOf(plan).postgresRebuildPlanHash).toBe(pgHash);
    expect(textOf(plan)).toContain("18 minutes");
    expect(dataOf(plan).phase).toBe("cutover");
    expect(JSON.stringify(plan)).not.toContain("private database diagnostic");
    const applied = await h.call("opscrew_apply", { postgresRebuildPlanHash: pgHash });
    expect(applied.isError, textOf(applied)).toBeFalsy();
    expect(dataOf(applied).postgresActivated).toBe(true);
    expect(JSON.stringify(applied)).not.toContain("private database diagnostic");
    expect(h.elicited).toHaveLength(1);
    expect(h.elicited[0]?.requestedSchema.properties).toHaveProperty("confirmation");
  });
  it("approves an online rehearsal through its remote-exec dialog and reports the next step", async () => {
    const h = await connect({
      tools: { runProvision: maintenance(pgHash, "rehearsal") },
      elicit: approveAll,
    });
    const result = await h.call("opscrew_apply", { postgresRebuildPlanHash: pgHash });
    expect(result.isError, textOf(result)).toBeFalsy();
    expect(textOf(result)).toContain("release staging");
    expect(h.elicited).toHaveLength(1);
    expect(JSON.stringify(result)).not.toMatch(/private archive|private database/);
  });
  it("returns the recovery outcome while keeping private diagnostics out of errors", async () => {
    for (const [error, message] of [
      [new PostgresRecoveryError("recovered"), "writers were recovered"],
      [new Error("private database diagnostic"), "check the current step"],
    ] as const) {
      const h = await connect({
        tools: {
          runProvision: async (phase, options) => {
            options?.onPostgresRebuild?.();
            phase.reporter.info("private database diagnostic");
            throw error;
          },
        },
      });
      const result = await h.call("opscrew_plan");
      expect(result.isError).toBe(true);
      expect(textOf(result)).toContain(message);
      expect(JSON.stringify(result)).not.toContain("private database diagnostic");
    }
  });
  it("refuses a changed hash before displaying a dialog and refuses mixed plans", async () => {
    const h = await connect({
      tools: { runProvision: maintenance("b6".repeat(32)) },
      elicit: approveAll,
    });
    expect(await h.call("opscrew_apply", { postgresRebuildPlanHash: pgHash })).toHaveProperty(
      "isError",
      true,
    );
    expect(
      await h.call("opscrew_apply", { postgresRebuildPlanHash: pgHash, planHash: pgHash }),
    ).toHaveProperty("isError", true);
    expect(h.elicited).toHaveLength(0);
  });
  it("requires a human answer in a client that supports dialogs", async () => {
    const noDialog = await connect({ tools: { runProvision: maintenance() } });
    expect(
      (await noDialog.call("opscrew_apply", { postgresRebuildPlanHash: pgHash })).isError,
    ).toBe(true);
    const declined = await connect({
      tools: { runProvision: maintenance(pgHash, "rehearsal") },
      elicit: () => ({ action: "decline" }),
    });
    expect(
      (await declined.call("opscrew_apply", { postgresRebuildPlanHash: pgHash })).isError,
    ).toBe(true);
    expect(declined.elicited).toHaveLength(1);
    const wrongName = await connect({
      tools: { runProvision: maintenance() },
      elicit: () => ({
        action: "accept",
        content: { confirmation: "wrong" },
      }),
    });
    expect(
      (await wrongName.call("opscrew_apply", { postgresRebuildPlanHash: pgHash })).isError,
    ).toBe(true);
  });
});

describe.skipIf(!findExecutable("git"))("a mail server (103)", () => {
  const SETUP = "1a".repeat(32);
  const MAILCOW = "2b".repeat(32);
  const RECORDS = "3c".repeat(32);
  const MX = "4d".repeat(32);
  const DONE = {
    dns: true,
    applied: { mailcow: false, dns: false },
    later: [] as LaterPlan[],
    replaces: [] as { record: string; hash: string }[],
  };

  /** Provision of a mail server that returns `result`, its host plans saved and described. */
  function mailProvision(result: Partial<ProvisionResult>): typeof runProvision {
    return async (phase) => {
      const hosts = [result.hostPlanHash, ...(result.serverHostPlanHashes ?? [])];
      for (const hash of hosts) {
        if (hash === undefined) continue;
        const file = hostPlanFile(phase.paths, hash);
        await mkdir(path.dirname(file), { recursive: true });
        await writeFile(file, JSON.stringify({ steps: [{ id: "step", state: "change" }] }));
        phase.reporter.info(
          `Host plan for ${hash === MAILCOW ? "mailcow" : "the server"}: ${hash}`,
        );
      }
      if (result.mailDnsPlanHash !== undefined) {
        phase.reporter.info(`Mail DNS plan hash: ${result.mailDnsPlanHash}`);
      }
      return { applied: false, outputs: {}, mailServer: DONE, ...result };
    };
  }

  /** What opscrew_plan answers when provision returns `result`. */
  async function planned(result: Partial<ProvisionResult>) {
    const h = await connect({ plan: mailPlan(), tools: { runProvision: mailProvision(result) } });
    const reply = await h.call("opscrew_plan");
    expect(reply.isError, textOf(reply)).toBeFalsy();
    return { text: textOf(reply), data: dataOf(reply) };
  }

  it("opscrew_plan names mailcow's and the records' pending plans and the command", async () => {
    const { text, data } = await planned({
      serverHostPlanHashes: [MAILCOW],
      mailDnsPlanHash: RECORDS,
    });
    const command = `opscrew provision --approve ${MAILCOW} --approve ${RECORDS}`;
    expect(data).toMatchObject({
      serverHostPlanHashes: [MAILCOW],
      mailDnsPlanHash: RECORDS,
      applyCommand: command,
    });
    expect(data).not.toHaveProperty("upToDate");
    expect(text).toContain(`Host plan for mailcow: ${MAILCOW}`);
    expect(text).toContain(`Mail DNS plan hash: ${RECORDS}`);
    expect(text).toContain(command);
    expect(text).toContain(
      `call opscrew_apply with otherPlanHashes ${JSON.stringify([MAILCOW, RECORDS])}`,
    );
    expect(text).not.toContain("nothing to apply");
  });

  it("opscrew_plan sends the server's own setup to opscrew_apply, and says what follows", async () => {
    const later = ["The host plan that installs mailcow follows."];
    const { text, data } = await planned({
      hostPlanHash: SETUP,
      mailServer: {
        ...DONE,
        later: later.map((why) => ({ plan: "the host plan that installs mailcow", why })),
      },
    });
    expect(text).toContain(`call opscrew_apply with planHash ${SETUP}`);
    expect(text).toContain(later[0]);
    expect(data).toMatchObject({
      hostPlanHash: SETUP,
      later,
      morePlans: [{ plan: "the host plan that installs mailcow", certain: true }],
    });
    expect(data).not.toHaveProperty("upToDate");
  });

  it("opscrew_plan calls it up to date only when nothing at all is left", async () => {
    const done = await planned({});
    expect(done.data.upToDate).toBe(true);
    expect(done.text).toContain("opscrew_verify");
    expect(done.text).not.toMatch(/GitHub|pull request/);
    const waiting = await planned({
      mailServer: {
        ...DONE,
        later: [{ noPlan: "a fixture", why: "The host plan that installs mailcow follows." }],
      },
    });
    expect(waiting.data).not.toHaveProperty("upToDate");
    expect(waiting.text).toContain("npx opscrew provision");
    const foreign = await planned({
      mailServer: { ...DONE, replaces: [{ record: "MX example.com", hash: MX }] },
    });
    expect(foreign.data).not.toHaveProperty("upToDate");
    expect(foreign.text).toContain(`--approve ${MX} --confirm MX --confirm example.com`);
  });

  it("opscrew_apply says what was set up, and sends nobody to secrets or a pull request", async () => {
    const h = await connect({
      plan: mailPlan(),
      elicit: approveAll,
      tools: {
        runProvision: mailProvision({
          hostPlanHash: SETUP,
          hostApplied: true,
          serverHostPlanHashes: [MAILCOW],
          mailDnsPlanHash: RECORDS,
          mailServer: { ...DONE, applied: { mailcow: true, dns: true } },
        }),
      },
    });
    await h.call("opscrew_plan");
    const reply = await h.call("opscrew_apply", { planHash: SETUP });
    const text = textOf(reply);
    expect(reply.isError, text).toBeFalsy();
    expect(text).toContain(`Set up mailcow (host plan ${MAILCOW}).`);
    expect(text).toContain(`Wrote the mail DNS records (plan ${RECORDS}).`);
    expect(text).toContain("Next: call opscrew_verify");
    expect(text).not.toMatch(/deploy secrets|pull request|production environment values/);
    expect(dataOf(reply)).not.toHaveProperty("secretsStored");
    expect(dataOf(reply)).not.toHaveProperty("nextStep");
  });

  it("opscrew_apply sends the user to the terminal once they declined mailcow's plan", async () => {
    const provision = mailProvision({ hostPlanHash: SETUP });
    const h = await connect({
      plan: mailPlan(),
      elicit: (params) =>
        params.message.includes("Set up mailcow") ? { action: "decline" } : approveAll(params),
      tools: {
        runProvision: async (phase, options) => {
          const result = await provision(phase, options);
          if (options?.planOnly === true) return result;
          await phase.approvals.request({
            kind: "iac-apply",
            title: "The server",
            details: "…",
            planHash: SETUP,
          });
          const { approved } = await phase.approvals.request({
            kind: "host-apply",
            title: "Set up mailcow",
            details: MAILCOW,
            planHash: MAILCOW,
          });
          if (approved) return result;
          throw new OpsCrewError("APPROVAL_REFUSED", "The host plan for mailcow was not approved.");
        },
      },
    });
    await h.call("opscrew_plan");
    const text = textOf(await h.call("opscrew_apply", { planHash: SETUP }));
    expect(text).toContain("The host plan for mailcow was not approved.");
    expect(text).toContain("`opscrew provision` in a terminal");
    expect(text).not.toContain("Cloudflare changes are applied");
    expect(text).not.toContain("opscrew_apply with its hashes");
  });
});

describe.skipIf(!findExecutable("git"))("every plan a run leaves to approve (536)", () => {
  const SERVER = "5e".repeat(32);
  const NETWORK_APP = "6f".repeat(32);
  const NETWORK_DATA = "7a".repeat(32);
  const UPTIME = "8b".repeat(32);

  /** An app whose database runs on a second server, with a private network between the two. */
  function serversPlan() {
    const base = testPlan({ deployed: true, userSecret: false });
    const split = {
      ...base,
      servers: [
        {
          name: "data",
          target: {
            provider: "hetzner" as const,
            mode: "vps-compose" as const,
            location: "nbg1",
            serverType: "cx23",
            backups: true,
          },
        },
      ],
      services: base.services.map((s) => (s.name === "db" ? { ...s, server: "data" } : s)),
    };
    const { network } = allocateNetwork(split, {}, testKeyMaker());
    return DeployPlanSchema.parse({ ...split, network });
  }

  const describeHost = (hash: string) =>
    `Host plan for server ${hash === SERVER ? "data" : "the private network"}: 1 to change.\n  ~ step\nHost plan hash: ${hash}`;

  /**
   * Provision with the host plans `pending` of the app's servers (`done` change nothing), and the
   * uptime Worker's Cloudflare plan with `uptime`; an apply asks for each. Records its options.
   */
  function serversProvision(
    input: { pending?: string[]; done?: string[]; uptime?: string },
    seen: Parameters<typeof runProvision>[1][] = [],
  ): typeof runProvision {
    const { pending = [], done = [], uptime } = input;
    return async (phase, options) => {
      seen.push(options);
      const uptimeText = `Cloudflare uptime plan for shop\n  + Worker\nPlan hash: ${uptime}`;
      if (options?.planOnly === true) {
        for (const hash of [...pending, ...done]) {
          const file = hostPlanFile(phase.paths, hash);
          await mkdir(path.dirname(file), { recursive: true });
          const state = pending.includes(hash) ? "change" : "ok";
          await writeFile(file, JSON.stringify({ steps: [{ id: "step", state }] }));
          phase.reporter.info(describeHost(hash));
        }
        if (uptime !== undefined) phase.reporter.info(uptimeText);
      } else {
        const ask = async (kind: "cloudflare-apply" | "host-apply", hash: string, text: string) => {
          const { approved, reason } = await phase.approvals.request({
            kind,
            title: "Apply a plan",
            details: text,
            planHash: hash,
          });
          if (!approved) throw new OpsCrewError("APPROVAL_REFUSED", `Not approved: ${reason}`);
        };
        if (uptime !== undefined) await ask("cloudflare-apply", uptime, uptimeText);
        for (const hash of pending) await ask("host-apply", hash, describeHost(hash));
      }
      const servers = [...pending, ...done];
      return {
        applied: false,
        outputs: {},
        ...(uptime === undefined ? {} : { uptimePlanHash: uptime }),
        ...(servers.length > 0 ? { serverHostPlanHashes: servers } : {}),
      };
    };
  }

  it("opscrew_plan names the host plans of a second server and the private network when only they wait", async () => {
    const h = await connect({
      plan: serversPlan(),
      tools: {
        runProvision: serversProvision({ pending: [SERVER, NETWORK_APP, NETWORK_DATA] }),
      },
    });
    const reply = await h.call("opscrew_plan");
    const text = textOf(reply);
    expect(reply.isError, text).toBeFalsy();
    const data = dataOf(reply);
    expect(data).not.toHaveProperty("upToDate");
    expect(text).not.toContain("nothing to apply");
    const hashes = [SERVER, NETWORK_APP, NETWORK_DATA];
    for (const hash of hashes) expect(text).toContain(describeHost(hash));
    expect(text).toContain("Show all three plans to the user");
    expect(data.otherPlanHashes).toEqual(hashes);
    expect(data.plans).toEqual(
      hashes.map((hash) => ({ hash, label: "host plan for one of the app's servers" })),
    );
    expect(text).toContain(`call opscrew_apply with otherPlanHashes ${JSON.stringify(hashes)}`);
    expect(data.applyCommand).toBe(
      `opscrew provision ${hashes.map((hash) => `--approve ${hash}`).join(" ")}`,
    );
  });

  it("opscrew_plan calls it up to date when no server's plan changes anything", async () => {
    const h = await connect({
      plan: serversPlan(),
      tools: { runProvision: serversProvision({ done: [SERVER, NETWORK_APP, NETWORK_DATA] }) },
    });
    const reply = await h.call("opscrew_plan");
    expect(dataOf(reply).upToDate, textOf(reply)).toBe(true);
    expect(textOf(reply)).toContain("there is nothing to apply");
    expect(dataOf(reply)).not.toHaveProperty("otherPlanHashes");
  });

  it("opscrew_plan doesn't call it up to date when a plan can't be made or checked yet", async () => {
    const later = "The private network's host plans follow once every server exists.";
    const h = await connect({
      plan: serversPlan(),
      tools: {
        runProvision: async () => ({
          applied: false,
          outputs: {},
          later: [{ noPlan: "a fixture", why: later }],
        }),
      },
    });
    const reply = await h.call("opscrew_plan");
    expect(reply.isError, textOf(reply)).toBeFalsy();
    expect(dataOf(reply)).not.toHaveProperty("upToDate");
    expect(dataOf(reply).later).toEqual([later]);
    expect(textOf(reply)).toContain(later);
    expect(textOf(reply)).toContain("`npx opscrew provision`");
  });

  it("opscrew_plan lets a finished app go on when a plan only couldn't be checked", async () => {
    const unchecked = "The previews' host plan (no Cloudflare token)";
    const notChecked = [{ text: unchecked, plan: "the previews' host plan" }];
    const h = await connect({
      plan: serversPlan(),
      tools: { runProvision: async () => ({ applied: false, outputs: {}, notChecked }) },
    });
    const reply = await h.call("opscrew_plan");
    const text = textOf(reply);
    expect(reply.isError, text).toBeFalsy();
    expect(dataOf(reply)).toMatchObject({
      notChecked: [unchecked],
      morePlans: [
        {
          plan: "the previews' host plan",
          certain: false,
          when: "if there is something to change; it couldn't be checked",
        },
      ],
    });
    expect(dataOf(reply)).not.toHaveProperty("upToDate");
    expect(dataOf(reply)).not.toHaveProperty("later");
    expect(text).toContain(`Not checked here: ${unchecked}.`);
    expect(text).not.toContain("something is left");
    expect(text).toContain("go on with opscrew_secure and opscrew_verify");
    expect(text).toContain("The user runs `npx opscrew provision` in a terminal");
  });

  it("opscrew_plan says what is left and what it couldn't check beside the plans that wait", async () => {
    const later = "The autoscaling controller's host plans follow once each server is set up.";
    const unchecked = "The previews' host plan (no Cloudflare token)";
    const notChecked = [{ text: unchecked, plan: "the previews' host plan" }];
    const provision = serversProvision({ pending: [SERVER] });
    const h = await connect({
      plan: serversPlan(),
      tools: {
        runProvision: async (phase, options) => ({
          ...(await provision(phase, options)),
          later: [
            { plan: "the autoscaling controller's host plans", why: later },
            { plan: "the previews' host plan", why: later, when: "if it needs a change" },
          ],
          notChecked,
        }),
      },
    });
    const reply = await h.call("opscrew_plan");
    expect(dataOf(reply)).toMatchObject({
      otherPlanHashes: [SERVER],
      later: [later, later],
      morePlans: [
        { plan: "the autoscaling controller's host plans", certain: true },
        { plan: "the previews' host plan", certain: false, when: "if it needs a change" },
      ],
      notChecked: [unchecked],
    });
    expect(textOf(reply)).toContain(describeHost(SERVER));
    expect(textOf(reply)).toContain(later);
    expect(textOf(reply)).toContain(`Not checked here: ${unchecked}.`);
  });

  it("opscrew_plan says why a name is typed: only a plan that deletes is called one", async () => {
    const provision = serversProvision({ pending: [SERVER, NETWORK_APP] });
    const reply = async (typedNames: Record<string, { phrase: string; deletes: boolean }>) => {
      const h = await connect({
        plan: serversPlan(),
        tools: {
          runProvision: async (phase, options) => ({
            ...(await provision(phase, options)),
            typedNames,
          }),
        },
      });
      return textOf(await h.call("opscrew_plan"));
    };
    const deletes = await reply({ [SERVER]: { phrase: "shop", deletes: true } });
    expect(deletes).toContain(
      'This plan deletes or replaces resources; the user must type "shop" to approve it.',
    );
    const moves = await reply({ [SERVER]: { phrase: "shop", deletes: false } });
    expect(moves).not.toContain("deletes or replaces");
    expect(moves).toContain(`(${SERVER.slice(0, 12)}), the user must type "shop".`);
  });

  it("opscrew_apply takes those hashes, and the user approves each in a dialog of its own", async () => {
    const seen: Parameters<typeof runProvision>[1][] = [];
    const h = await connect({
      elicit: approveAll,
      plan: serversPlan(),
      tools: {
        runProvision: serversProvision({ pending: [SERVER, NETWORK_APP], uptime: UPTIME }, seen),
      },
    });
    const planned = dataOf(await h.call("opscrew_plan"));
    expect(planned.otherPlanHashes).toEqual([UPTIME, SERVER, NETWORK_APP]);
    const applied = await h.call("opscrew_apply", { otherPlanHashes: planned.otherPlanHashes });
    expect(applied.isError, textOf(applied)).toBeFalsy();
    expect(h.elicited).toHaveLength(3);
    for (const hash of [UPTIME, SERVER, NETWORK_APP]) {
      expect(h.elicited.filter((e) => e.message.includes(hash))).toHaveLength(1);
      expect(textOf(applied)).toContain(hash);
    }
    expect(seen[1]?.approveHashes).toEqual([UPTIME, SERVER, NETWORK_APP]);
  });

  it("opscrew_apply names a plan the run didn't ask for, and a hash given twice once", async () => {
    const seen: Parameters<typeof runProvision>[1][] = [];
    const h = await connect({
      elicit: approveAll,
      plan: serversPlan(),
      tools: { runProvision: serversProvision({ pending: [SERVER] }, seen) },
    });
    await h.call("opscrew_plan");
    const applied = await h.call("opscrew_apply", {
      otherPlanHashes: [SERVER, SERVER.toUpperCase(), NETWORK_APP, NETWORK_APP],
    });
    const text = textOf(applied);
    expect(applied.isError, text).toBeFalsy();
    expect(seen[1]?.approveHashes).toEqual([SERVER, NETWORK_APP]);
    expect(h.elicited).toHaveLength(1);
    expect(text).toContain(`Applied the other plans the user approved: ${SERVER}.`);
    expect(text).toContain(
      `Not asked for in this run, so not applied by it: ${NETWORK_APP}. Call opscrew_plan again to see whether anything is left of that plan.`,
    );
    expect(dataOf(applied).otherPlanHashes).toEqual([SERVER]);
  });

  it("opscrew_apply answers a hash no plan has with the tool to call, not a terminal command", async () => {
    const h = await connect({
      elicit: approveAll,
      plan: serversPlan(),
      tools: {
        runProvision: async () => {
          throw new OpsCrewError("PLAN_HASH_MISMATCH", `No saved plan has the hash ${SERVER}.`, {
            hint: "Run `opscrew provision --plan-only` again, review the plan and approve the new hash.",
          });
        },
      },
    });
    const refused = await h.call("opscrew_apply", { otherPlanHashes: [SERVER] });
    expect(refused.isError).toBe(true);
    const text = JSON.stringify(refused);
    expect(text).toContain(`No saved plan has the hash ${SERVER}.`);
    expect(text).toContain("Call opscrew_plan again");
    expect(text).not.toContain("--plan-only");
  });

  describe("a switch to separate PostgreSQL logins", () => {
    const SWITCH = "5b".repeat(32);
    const described = `Switch db to separate logins:\nTake a snapshot of db now.\nSwitch hash: ${SWITCH}`;
    /** Provision that shows the switch, beside the host plan of a server with `beside`. */
    const switching = (beside: boolean): typeof runProvision => {
      const provision = serversProvision(beside ? { pending: [SERVER] } : {});
      return async (phase, options) => {
        const result = await provision(phase, options);
        phase.reporter.info(described);
        return { ...result, postgresLoginsPlanHash: SWITCH };
      };
    };

    it("is left for the terminal when no production values are given to this server", async () => {
      const h = await connect({ plan: serversPlan(), tools: { runProvision: switching(true) } });
      const reply = await h.call("opscrew_plan");
      const text = textOf(reply);
      expect(dataOf(reply)).toMatchObject({
        otherPlanHashes: [SERVER],
        terminalPlanHashes: [SWITCH],
      });
      expect(text).toContain(described);
      expect(text).toContain(`call opscrew_apply with otherPlanHashes ${JSON.stringify([SERVER])}`);
      expect(text).toContain("Not for opscrew_apply: the switch to separate PostgreSQL logins");
      expect(text).toContain(`--approve ${SWITCH}`);
    });

    it("alone asks for no opscrew_apply at all", async () => {
      const h = await connect({ plan: serversPlan(), tools: { runProvision: switching(false) } });
      const reply = await h.call("opscrew_plan");
      expect(dataOf(reply)).not.toHaveProperty("otherPlanHashes");
      expect(dataOf(reply)).not.toHaveProperty("upToDate");
      expect(textOf(reply)).not.toContain("call opscrew_apply with");
      expect(textOf(reply)).toContain("The user runs this in a terminal:");
    });

    it("goes to opscrew_apply when this server has the production values", async () => {
      const h = await connect({
        plan: serversPlan(),
        env: { OPSCREW_APP_ENV_FILE: "app.env" },
        tools: { runProvision: switching(true) },
      });
      const data = dataOf(await h.call("opscrew_plan"));
      expect(data.otherPlanHashes).toEqual([SWITCH, SERVER]);
      expect(data).not.toHaveProperty("terminalPlanHashes");
    });

    it("is passed on as left when an apply couldn't make it", async () => {
      const later = "The switch of db to separate logins isn't made.";
      const provision = serversProvision({ pending: [SERVER] });
      const h = await connect({
        elicit: approveAll,
        plan: serversPlan(),
        tools: {
          runProvision: async (phase, options) => ({
            ...(await provision(phase, options)),
            ...(options?.planOnly === true ? {} : { later: [{ noPlan: "a fixture", why: later }] }),
          }),
        },
      });
      await h.call("opscrew_plan");
      const applied = await h.call("opscrew_apply", { otherPlanHashes: [SERVER, SWITCH] });
      expect(applied.isError, textOf(applied)).toBeFalsy();
      expect(textOf(applied)).toContain(later);
      expect(dataOf(applied).later).toEqual([later]);
      expect(dataOf(applied).otherPlanHashes).toEqual([SERVER]);
    });
  });

  it("a Swarm's plan goes through both tools, with a Swarm's next step", async () => {
    const SWARM = "7d".repeat(32);
    const text = `Swarm stack: shop (update existing)\nSaved Swarm host plan. Approve it with ${SWARM}.`;
    const base = testPlan({ userSecret: false });
    const h = await connect({
      elicit: approveAll,
      plan: DeployPlanSchema.parse({
        ...base,
        target: {
          provider: "own",
          mode: "vps-compose",
          arch: "amd64",
          access: "public",
          swarm: true,
        },
        dns: { ...base.dns, proxied: false },
        deploy: { ...base.deploy, snapshots: false },
      }),
      tools: {
        runProvision: async (phase, options) => {
          if (options?.planOnly === true) phase.reporter.info(text);
          else {
            await phase.approvals.request({
              kind: "host-apply",
              title: "Deploy Docker Swarm stack",
              details: text,
              planHash: SWARM,
            });
          }
          const applied = options?.planOnly !== true;
          return { applied, stackApplied: applied, outputs: {}, swarmPlanHash: SWARM };
        },
      },
    });
    const planned = await h.call("opscrew_plan");
    expect(planned.isError, textOf(planned)).toBeFalsy();
    expect(dataOf(planned).otherPlanHashes).toEqual([SWARM]);
    expect(textOf(planned)).toContain("there is nothing to apply: go on with opscrew_verify");
    const applied = await h.call("opscrew_apply", { otherPlanHashes: [SWARM] });
    const said = textOf(applied);
    expect(applied.isError, said).toBeFalsy();
    expect(h.elicited).toHaveLength(1);
    expect(said).toContain(`Deployed the app's stack on the user's Docker Swarm (plan ${SWARM}).`);
    expect(said).toContain("Next: call opscrew_verify to check the live site.");
    for (const wrong of ["merge the pull request", "NOT stored", "infrastructure needed no change"])
      expect(said).not.toContain(wrong);
    expect(dataOf(applied)).toMatchObject({ swarmPlanHash: SWARM, otherPlanHashes: [SWARM] });
    expect(dataOf(applied)).not.toHaveProperty("nextStep");
  });

  it("takes the order of a provider's object storage, which has no infrastructure plan yet", async () => {
    const ORDER = "9c".repeat(32);
    const text = `Object storage plan: order it\n  + object storage\nPlan hash: ${ORDER}`;
    const h = await connect({
      elicit: approveAll,
      plan: serversPlan(),
      tools: {
        runProvision: async (phase, options) => {
          const { files } = phase.paths;
          if (options?.planOnly === true) {
            await mkdir(files.plansDir, { recursive: true });
            await writeFile(path.join(files.plansDir, `object-storage-${ORDER}.json`), "{}");
            phase.reporter.info(text);
          } else {
            await phase.approvals.request({
              kind: "iac-apply",
              title: "Order object storage",
              details: text,
              planHash: ORDER,
            });
          }
          return { applied: false, outputs: {}, storagePlanHash: ORDER };
        },
      },
    });
    const planned = await h.call("opscrew_plan");
    expect(planned.isError, textOf(planned)).toBeFalsy();
    expect(textOf(planned)).toContain(text);
    expect(textOf(planned)).toContain(`call opscrew_apply with storagePlanHash ${ORDER}`);
    const applied = await h.call("opscrew_apply", { storagePlanHash: ORDER });
    expect(applied.isError, textOf(applied)).toBeFalsy();
    expect(h.elicited).toHaveLength(1);
  });

  it("opscrew_apply refuses the uptime check's Cloudflare plan it was not given, before its dialog", async () => {
    const h = await connect({
      elicit: approveAll,
      plan: serversPlan(),
      tools: { runProvision: serversProvision({ pending: [SERVER], uptime: UPTIME }) },
    });
    await h.call("opscrew_plan");
    const refused = await h.call("opscrew_apply", { otherPlanHashes: [SERVER] });
    expect(refused.isError).toBe(true);
    expect(h.elicited).toEqual([]);
  });

  it("opscrew_apply refuses what is not a hash, and changes nothing the user declines", async () => {
    const h = await connect({
      elicit: () => ({ action: "decline" }),
      plan: serversPlan(),
      tools: { runProvision: serversProvision({ pending: [SERVER] }) },
    });
    const wrong = await h.call("opscrew_apply", { otherPlanHashes: ["the first one"] });
    expect(textOf(wrong)).toContain("64-character SHA-256");
    expect(h.elicited).toEqual([]);
    const declined = await h.call("opscrew_apply", { otherPlanHashes: [SERVER] });
    expect(declined.isError).toBe(true);
    expect(h.elicited).toHaveLength(1);
    expect(JSON.stringify(declined)).not.toContain("--approve");
  });

  it("opscrew_render, opscrew_plan, and opscrew_apply refuse an unmigrated Docker -> native LinuxGSM switch before any dialog or change (issue #632 item 1)", async () => {
    const dockerBase = DeployPlanSchema.parse({
      ...testPlan({ deployed: true }),
      deploy: { ...testPlan().deploy, strategy: "recreate" },
      gameServer: {
        runtime: "docker",
        agent: {
          enabled: true,
          console: "linuxgsm",
          appDataPath: "/data",
          allowedActions: ["status", "restart"],
        },
      },
    });
    const h = await connect({
      elicit: approveAll,
      plan: dockerBase,
    });
    // Switch working-copy plan.yaml to linuxgsm without migrating (simulating `opscrew design`).
    const switched = DeployPlanSchema.parse({
      ...dockerBase,
      gameServer: {
        runtime: "linuxgsm",
        linuxgsm: { serverScript: "armarserver" },
        agent: {
          enabled: true,
          console: "linuxgsm",
          allowedActions: ["status", "restart"],
        },
      },
    });
    await writeArtifact("plan", path.join(h.root, "opscrew", "plan.yaml"), switched);

    const rendered = await h.call("opscrew_render");
    expect(rendered.isError).toBe(true);
    expect(textOf(rendered)).toContain("opscrew game migrate");

    const planned = await h.call("opscrew_plan");
    expect(planned.isError).toBe(true);
    expect(textOf(planned)).toContain("opscrew game migrate");

    const applied = await h.call("opscrew_apply", { planHash: "a".repeat(64) });
    expect(applied.isError).toBe(true);
    expect(textOf(applied)).toContain("opscrew game migrate");
    expect(h.elicited).toEqual([]);
    expect(h.engine.calls).toEqual([]);
  });
});
