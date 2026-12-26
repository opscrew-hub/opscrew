/** What a deploy workflow reads, `opscrew provision` must store: it drops every name not listed. */
import { type DeployPlan, DeployPlanSchema } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { homePlan, noWebPlan, testContext, testPlan } from "../__fixtures__/plans";
import {
  garageStoragePlan,
  withLogins,
  withPlacement,
  withPooler,
  withServices,
} from "../catalog/__fixtures__/plans";
import { portainerTestPlan } from "../portainer-target/__fixtures__/plans";
import { agentUnavailable } from "../runtime/agent";
import { cloudflarePlan, pagesPlan, ssrPlan } from "../serverless/__fixtures__/plans";
import { stampPlan } from "../swarm/__fixtures__/stamp";
import { nativePlan, nativeServersPlan } from "./__fixtures__/native-servers";
import { withOwnDatabase } from "./__fixtures__/own-database";
import {
  inEnvironment,
  localhostPlan,
  ofApp,
  serverPlan,
  splitPlan,
  withMonitoring,
  withProcesses,
  withSqlite,
} from "./__fixtures__/plans";
import { poolPlan, scalingPlan } from "./__fixtures__/scaling";
import { AGENT_TOKEN_SECRET, AGENT_URL_VARIABLE } from "./agent";
import { GAME_AGENT_TOKEN_SECRET } from "./game-agent";
import { deploySecretName, deploySecretNamesFor, renderWorkflowFiles } from "./index";

/** `plan` with its PostgreSQL on logins of its own and a pooler, which the workers go past. */
const pooled = (plan: DeployPlan): DeployPlan => ({
  ...plan,
  services: withPooler(withLogins(testPlan({ domain: "shop.example.com", postgres: true })))
    .services,
});

/** `plan` deployed by another Git host's pipeline. */
const onHost = (plan: DeployPlan, cicd: Partial<DeployPlan["cicd"]>): DeployPlan => ({
  ...plan,
  cicd: { ...plan.cicd, ...cicd },
});
const FORGEJO = { provider: "forgejo-actions", registry: "forgejo-registry" } as const;
const AZURE = {
  provider: "azure-pipelines",
  registry: "acr",
  registryHost: "acmeshop.azurecr.io",
} as const;

const tunnel = testPlan({ provider: "own", access: "tunnel", domain: "shop.example.com" });
const PLANS: Record<string, DeployPlan> = {
  server: serverPlan(),
  "without a domain": testPlan(),
  "password on the site": DeployPlanSchema.parse({
    ...serverPlan(),
    security: { ...serverPlan().security, basicAuth: { username: "team" } },
  }),
  "an environment": inEnvironment(serverPlan(), { name: "qa", runner: "server" }),
  "a further app": ofApp(serverPlan(), "docs"),
  tunnel,
  home: homePlan(),
  "this computer": localhostPlan(),
  "no web address": noWebPlan(),
  "extra servers": splitPlan(),
  "extra servers without public SSH": inEnvironment(splitPlan({ publicSsh: false }), {
    runner: "server",
  }),
  "services on another server": withPlacement(serverPlan(), {}),
  "separate logins and a pooler": pooled(serverPlan()),
  "every kind of login": withServices([
    { kind: "postgres", name: "db" },
    { kind: "mysql", name: "orders" },
    { kind: "valkey", name: "cache" },
  ]),
  workers: withProcesses(serverPlan(), { workers: [{ name: "mailer", command: "node m.js" }] }),
  monitoring: withMonitoring(serverPlan()),
  sqlite: withSqlite(serverPlan()),
  "a storage server": garageStoragePlan(),
  swarm: stampPlan(),
  "copies on kept servers": pooled(scalingPlan()),
  "copies on created servers": pooled(poolPlan()),
  "web copies on created servers": poolPlan({ workerPool: false, keptWeb: true }),
  // What a companion reads through `envFrom` comes from the app's own settings (070).
  companions: withOwnDatabase(serverPlan()),
  "a native game": nativePlan("own", { postgres: true }),
  "a native game with extra servers": nativeServersPlan({
    host: "hetzner",
    game: "armarserver",
    pooler: true,
    serviceOnGameHost: true,
  }),
  "Portainer's updater": portainerTestPlan({ redeploy: "updater" }),
  "Portainer through Cloudflare": portainerTestPlan({ redeploy: "cloudflare" }),
  "Cloudflare's hosting": cloudflarePlan({ env: ["API_URL"] }),
  "Cloudflare's hosting, rendered there": ssrPlan({ env: ["API_URL"] }),
  "GitHub Pages": pagesPlan({ env: ["PUBLIC_API_URL"] }),
  Forgejo: onHost(serverPlan(), FORGEJO),
  "created servers on Forgejo": onHost(pooled(poolPlan()), FORGEJO),
  "Azure DevOps": onHost(serverPlan(), AZURE),
};

/**
 * Read by the workflow, but not provision's to store: GitHub's own token, what Azure's pipeline sets
 * itself, the two tokens and the address the dashboard or the owner stores, and the `_NEW` ones a move to another
 * Cloudflare account sets.
 */
function isOthers(plan: DeployPlan, name: string): boolean {
  return (
    ["GITHUB_TOKEN", "OPSCREW_IMAGE_BASE", "OPSCREW_BUILT_IMAGE", AGENT_URL_VARIABLE].includes(
      name,
    ) ||
    name.endsWith("_NEW") ||
    [AGENT_TOKEN_SECRET, GAME_AGENT_TOKEN_SECRET].some(
      (own) => deploySecretName(plan, own) === name,
    )
  );
}

describe("the deploy secrets of a plan", () => {
  it.each(Object.entries(PLANS))("list every one its workflow reads: %s", (_name, plan) => {
    const listed = new Set(deploySecretNamesFor(plan).map((name) => deploySecretName(plan, name)));
    const files = renderWorkflowFiles(plan, {
      ...testContext(agentUnavailable(plan) === undefined ? { serverAgent: "on" } : {}),
      ...(plan.dns.domain === undefined ? {} : { originTls: { hostnames: [plan.dns.domain] } }),
      ...(plan.target.provider === "localhost"
        ? { localhost: { hostname: "shop.localhost" } }
        : {}),
    });
    const text = files.map((file) => file.content).join("\n");
    const read = new Set(
      [...text.matchAll(/secrets\.([A-Z][A-Z0-9_]*)|: ["']?\$\((OPSCREW_[A-Z0-9_]+)\)/g)].map(
        ([, github, azure]) => github ?? azure ?? "",
      ),
    );
    expect(read.size).toBeGreaterThan(0);
    expect([...read].filter((name) => !listed.has(name) && !isOthers(plan, name))).toEqual([]);
  });
});
